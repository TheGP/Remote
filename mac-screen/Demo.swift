import AppKit
import CoreVideo

/// A drawn desktop for tests. It needs no permissions and shows what the phone sent.
final class Demo: PictureSource {
    var onPicture: ((CVPixelBuffer) -> Void)?
    var onEnd: ((String) -> Void)?
    let display = CGRect(x: 0, y: 0, width: 1920, height: 1080)
    private let lock = NSLock()
    private var timer: DispatchSourceTimer?
    private var typed = "", actions: [String] = [], clicks: [CGPoint] = [], scrolled = 0.0, count = 0

    func start(longestSide: Int) async throws {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "demo", qos: .userInteractive))
        timer.schedule(deadline: .now(), repeating: 1.0 / 30)
        timer.setEventHandler { [weak self] in self?.draw() }
        timer.resume()
        self.timer = timer
    }

    func stop() { timer?.cancel(); timer = nil }

    func handle(_ message: [String: Any]) {
        lock.lock(); defer { lock.unlock() }
        let place = CGPoint(x: message["x"] as? Double ?? 0, y: message["y"] as? Double ?? 0)
        switch message["type"] as? String {
        case "text": typed += message["text"] as? String ?? ""
        case "button": if message["down"] as? Bool == true { clicks.append(place) }
        case "scroll": scrolled += message["dy"] as? Double ?? 0
        case "move": return
        default: break
        }
        actions.append(message.filter { $0.key != "type" }.map { "\($0.key)=\($0.value)" }.sorted().joined(separator: " ").replacingOccurrences(of: "\n", with: "⏎"))
        actions[actions.count - 1] = "\(message["type"] ?? "") " + actions[actions.count - 1]
        actions = actions.suffix(12)
    }

    private func draw() {
        var made: CVPixelBuffer?
        CVPixelBufferCreate(nil, 1920, 1080, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &made)
        guard let buffer = made else { return }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []); onPicture?(buffer) }
        guard let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: 1920, height: 1080, bitsPerComponent: 8,
                                      bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpace(name: CGColorSpace.itur_709)!,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else { return }
        context.translateBy(x: 0, y: 1080); context.scaleBy(x: 1, y: -1)
        NSGraphicsContext.saveGraphicsState(); defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
        lock.lock(); defer { lock.unlock() }
        count += 1
        func fill(_ rect: CGRect, _ red: Double, _ green: Double, _ blue: Double, _ round: CGFloat = 0) {
            NSColor(srgbRed: red, green: green, blue: blue, alpha: 1).setFill()
            NSBezierPath(roundedRect: rect, xRadius: round, yRadius: round).fill()
        }
        func write(_ text: String, _ x: CGFloat, _ y: CGFloat, _ size: CGFloat, _ color: NSColor = .black) {
            (text as NSString).draw(at: CGPoint(x: x, y: y), withAttributes: [.font: NSFont.systemFont(ofSize: size), .foregroundColor: color])
        }
        fill(display, 0.16, 0.36, 0.42)
        fill(CGRect(x: 0, y: 0, width: 1920, height: 30), 0.93, 0.94, 0.94)
        write("Test desktop    File    Edit    View    Window", 20, 5, 15)
        write(String(format: "%06d", count), 1820, 5, 15)
        fill(CGRect(x: 260, y: 120, width: 1000, height: 760), 0.98, 0.98, 0.98, 14)
        fill(CGRect(x: 280, y: 138, width: 14, height: 14), 0.95, 0.37, 0.34, 7)
        fill(CGRect(x: 302, y: 138, width: 14, height: 14), 0.96, 0.74, 0.25, 7)
        fill(CGRect(x: 324, y: 138, width: 14, height: 14), 0.25, 0.78, 0.35, 7)
        write("Typed: " + typed.suffix(60), 300, 190, 26)
        write("Scrolled: \(Int(scrolled))", 300, 235, 18, .darkGray)
        for (index, action) in actions.enumerated() { write(action, 300, 290 + CGFloat(index) * 34, 18, .darkGray) }
        fill(CGRect(x: 1360, y: 300, width: 220, height: 220), 0.93, 0.6, 0.2, 110)
        fill(CGRect(x: 1360 + 180 * abs(sin(Double(count) / 40)), y: 600, width: 40, height: 40), 1, 1, 1, 20)
        for place in clicks.suffix(8) {
            NSColor.red.setStroke()
            let ring = NSBezierPath(ovalIn: CGRect(x: place.x - 14, y: place.y - 14, width: 28, height: 28)); ring.lineWidth = 4; ring.stroke()
        }
        fill(CGRect(x: 610, y: 1010, width: 700, height: 60), 0.85, 0.88, 0.88, 16)
    }
}
