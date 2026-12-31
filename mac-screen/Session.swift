import CoreGraphics
import CoreVideo
import Foundation
import IOKit.pwr_mgt

/// One phone watching and controlling this Mac. Everything here runs on one queue.
final class Session: @unchecked Sendable {
    private let socket: Int32
    private let source: PictureSource
    private let queue = DispatchQueue(label: "screen.session", qos: .userInteractive)
    private let writing = DispatchQueue(label: "screen.write", qos: .userInteractive)
    private let encoder = Encoder()
    private let input = Input()
    private var pace = Pace()
    private var number: UInt32 = 0
    private var latest: CVPixelBuffer?
    private var isLatestSent = true, needsKey = true, started = false, ended = false
    private var sharpened = 0, encodedAt = 0.0
    private var pointer = CGPoint(x: -1, y: -1), isLocked = false
    /// The phone hears it once at the start, because the window can close while the phone is away.
    private var password: PasswordWindow?, lookedAt = 0.0
    private var timer: DispatchSourceTimer?
    private var awake: IOPMAssertionID = 0
    private let reading = DispatchSemaphore(value: 0)
    /// Only used while writing. Later data must never reach another connection that got the same number.
    private var isClosed = false
    var onEnd: (() -> Void)?

    init(socket: Int32, source: PictureSource) { (self.socket, self.source) = (socket, source) }

    private var now: Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

    func run() {
        // The same way as the pictures, so it never overtakes one that still needs the old format.
        encoder.onFormat = { [weak self] format in self?.queue.async { self?.write(ScreenWire.pack(.format, format.data)) } }
        encoder.onFrame = { [weak self] picture, isKey in
            guard let self else { return }
            // The encoder calls from its own thread, one picture after the other.
            queue.async {
                self.number += 1
                self.pace.didSend(self.number, at: self.now)
                self.write(ScreenWire.pack(.frame, ScreenWire.Frame(number: self.number, isKey: isKey, picture: picture).data))
            }
        }
        source.onPicture = { [weak self] picture in
            guard let self else { return }
            queue.async { self.latest = picture; self.isLatestSent = false; self.sharpened = 0; self.send() }
        }
        source.onEnd = { [weak self] reason in self?.queue.async { self?.problem("stopped", "The picture stopped: \(reason)"); self?.end() } }
        Thread.detachNewThread { [self] in read(); reading.signal() }
    }

    /// The reason is only for a phone that is still there.
    func end(because reason: String? = nil) {
        queue.async { [self] in
            guard !ended else { return }
            if let reason { problem("taken", reason) }
            ended = true
            timer?.cancel()
            source.onPicture = nil
            source.stop()
            encoder.stop()
            input.releaseAll(in: source.display)
            if awake != 0 { IOPMAssertionRelease(awake) }
            // The rest is written first, unless the phone takes nothing any more. Closing then wakes the reading thread,
            // and the number is freed only after both directions are done.
            let last = DispatchWorkItem { [self] in shutdown(socket, SHUT_RDWR) }
            writing.async(execute: last)
            queue.asyncAfter(deadline: .now() + 1) { [self] in if last.wait(timeout: .now()) == .timedOut { shutdown(socket, SHUT_RDWR) } }
            writing.async { [self] in reading.wait(); isClosed = true; close(socket); onEnd?() }
        }
    }

    // MARK: Messages from the phone

    private func read() {
        var reader = ScreenWire.Reader(), space = [UInt8](repeating: 0, count: 64 * 1024)
        loop: while true {
            let count = Darwin.read(socket, &space, space.count)
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { break }
            reader.append(space[..<count])
            do {
                while let (kind, content) = try reader.next() {
                    guard kind == .message, let message = try JSONSerialization.jsonObject(with: content) as? [String: Any] else { break loop }
                    queue.async { self.handle(message) }
                }
            } catch { break }
        }
        end()
    }

    private func handle(_ message: [String: Any]) {
        guard !ended else { return }
        switch message["type"] as? String {
        case "start": start(longestSide: min(3840, max(640, message["longestSide"] as? Int ?? 1920)))
        case "ack":
            if let number = message["number"] as? Int, pace.didArrive(UInt32(clamping: number), at: now) { encoder.set(bitRate: pace.bitRate) }
            send()
        case "refresh":
            needsKey = true
            isLatestSent = false
            send()
        case "wake": wake()
        case "named": named(message)
        case "password" where message["cancel"] as? Bool == true:
            // Escape means Cancel in these windows. It is only pressed while one of them has the keyboard.
            let state = PasswordWindow.now, isPressed = !(source is Demo) && state != .closed && PasswordWindow.cancel(), isEscaped = !isPressed && !(source is Demo) && state == .open(takesText: true)
            if isEscaped { input.escape() }
            write(ScreenWire.pack(["type": "named", "id": message["id"] as? Int ?? 0, "done": isPressed || isEscaped]))
        case "password":
            // It is only typed while the window of macOS has the keyboard, so it can never end up in another app.
            let text = message["text"] as? String ?? "", isDone = !(source is Demo) && !text.isEmpty && text.count <= 500 && !text.contains(where: \.isNewline) && PasswordWindow.now == .open(takesText: true)
            if isDone { input.enter(text) }
            write(ScreenWire.pack(["type": "named", "id": message["id"] as? Int ?? 0, "done": isDone]))
        case "ping": write(ScreenWire.pack(["type": "pong", "id": message["id"] as? Int ?? 0]))
        default:
            if let demo = source as? Demo { demo.handle(message) } else { input.handle(message, in: source.display) }
            if let x = message["x"] as? Double, let y = message["y"] as? Double { pointer = CGPoint(x: x, y: y) }
        }
    }

    /// A short spoken order, such as "click Send", "open Safari" or "go to google.com". The phone hears back whether it was done, when the next step can follow.
    private func named(_ message: [String: Any]) {
        let name = String((message["name"] as? String ?? "").prefix(200)), id = message["id"] as? Int ?? 0, display = source.display
        let answer: @Sendable (Bool) -> Void = { [weak self] isDone in self?.queue.async { self?.write(ScreenWire.pack(["type": "named", "id": id, "done": isDone])) } }
        guard !(source is Demo) else { answer(false); return }
        // Looking through a big window takes a moment, and the pictures go on meanwhile.
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            switch message["action"] as? String {
            case "open": Named.open(name, done: answer); return
            case "go": Named.go(to: String((message["address"] as? String ?? "").prefix(4000)), done: answer); return
            case "site":
                let site = Named.site()
                self?.queue.async { self?.write(ScreenWire.pack(["type": "named", "id": id, "done": site != nil, "site": site ?? ""])) }
                return
            default: break
            }
            guard Input.isAllowed, let place = Named.place(of: name, in: display, patience: min(3, max(0, message["patience"] as? Double ?? 0))) else { answer(false); return }
            self?.queue.async {
                guard let self, !self.ended else { return }
                let clicks = min(2, max(1, message["clicks"] as? Int ?? 1)), button = message["right"] as? Bool == true ? "right" : "left"
                for click in 1 ... clicks {
                    for isDown in [true, false] {
                        self.input.handle(["type": "button", "button": button, "down": isDown, "clicks": click, "x": place.x - display.minX, "y": place.y - display.minY], in: display)
                    }
                }
                answer(true)
            }
        }
    }

    private func start(longestSide: Int) {
        guard !started else { return }
        started = true
        let isDemo = source is Demo
        let display = source.display
        write(ScreenWire.pack([
            "type": "hello", "version": 1, "name": Host.current().localizedName ?? "Mac", "width": display.width, "height": display.height,
            "control": isDemo || Input.isAllowed, "names": !isDemo, "pages": !isDemo
        ]))
        guard isDemo || CGPreflightScreenCaptureAccess() else {
            problem("permission", "Allow “Remote Codex Screen” under Screen & System Audio Recording in this Mac’s Privacy & Security settings, then try again.")
            end()
            return
        }
        IOPMAssertionCreateWithName(kIOPMAssertionTypeNoDisplaySleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), "Shown on your iPhone" as CFString, &awake)
        wake()
        Task { [self] in
            do { try await source.start(longestSide: longestSide) }
            catch { queue.async { self.problem("stopped", "The screen could not be shown: \(error.localizedDescription)"); self.end() } }
        }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: 1.0 / 30)
        timer.setEventHandler { [weak self] in self?.tick(isDemo) }
        timer.resume()
        self.timer = timer
    }

    /// Turns on a display that went dark.
    private func wake() {
        var id: IOPMAssertionID = 0
        IOPMAssertionDeclareUserActivity("Shown on your iPhone" as CFString, kIOPMUserActiveLocal, &id)
    }

    private func tick(_ isDemo: Bool) {
        send()
        sharpen()
        guard !isDemo else { return }
        // Someone else moved the pointer, for example an AI agent.
        if let place = CGEvent(source: nil)?.location {
            let next = CGPoint(x: place.x - source.display.minX, y: place.y - source.display.minY)
            if hypot(next.x - pointer.x, next.y - pointer.y) > 1.5 {
                pointer = next
                write(ScreenWire.pack(["type": "pointer", "x": next.x, "y": next.y]))
            }
        }
        if now - lookedAt > 0.4 {
            lookedAt = now
            let next = PasswordWindow.now
            if next != password {
                password = next
                write(ScreenWire.pack(["type": "password", "open": next != .closed, "takesText": next == .open(takesText: true), "reason": next == .closed ? "" : PasswordWindow.reason]))
            }
        }
        let locked = (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true
        if locked != isLocked {
            isLocked = locked
            write(ScreenWire.pack(["type": "locked", "locked": locked]))
        }
    }

    // MARK: Pictures

    private func send() {
        guard !ended, !isLatestSent, let latest, pace.maySend(at: now) else { return }
        isLatestSent = true
        encodedAt = now
        encoder.encode(latest, isKey: needsKey, bitRate: pace.bitRate)
        needsKey = false
    }

    /// Movement is sent with less detail. Once the screen is still, a few more passes make small text sharp.
    private func sharpen() {
        guard isLatestSent, sharpened < 4, latest != nil, now - encodedAt > 0.12 else { return }
        sharpened += 1
        isLatestSent = false
        send()
    }

    private func problem(_ reason: String, _ text: String) { write(ScreenWire.pack(["type": "problem", "reason": reason, "text": text])) }

    private func write(_ data: Data) {
        writing.async { [self] in
            guard !isClosed else { return }
            var sent = 0
            data.withUnsafeBytes { bytes in
                while sent < bytes.count {
                    let count = Darwin.write(socket, bytes.baseAddress! + sent, bytes.count - sent)
                    if count < 0, errno == EINTR { continue }
                    guard count > 0 else { end(); return }
                    sent += count
                }
            }
        }
    }
}
