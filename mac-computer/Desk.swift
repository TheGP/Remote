import AppKit
import ApplicationServices

/// Answers the AI's tools over a socket that only programs of this account reach. One line of JSON comes in, one goes out.
///   {"do": "windows"}                                        the open windows, from front to back, and whether macOS asks for a password
///   {"do": "look", "window", "pid", "picture": true}         one window: its elements and a picture
///   {"do": "calm", "window", "pid", "least", "most"}         waits until the window stops changing
///   {"do": "act", "window", "pid", "action": "click", …}     one step in it
final class Desk {
    private let path: String
    private let queue = DispatchQueue(label: "desk", qos: .userInteractive)
    private let eyes = Eyes()
    private lazy var hand = Hand(eyes)

    init(_ path: String) { self.path = path }

    func listen() {
        try? FileManager.default.createDirectory(at: URL(filePath: path).deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        unlink(path)
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else { print("The socket path is too long."); return }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        umask(0o177)
        let isBound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } } == 0
        umask(0o077)
        guard isBound, Darwin.listen(listener, 4) == 0 else { print("The socket could not open: \(String(cString: strerror(errno)))"); return }
        Thread.detachNewThread { [self] in
            while true {
                let client = accept(listener, nil, nil)
                guard client >= 0 else { if errno == EINTR || errno == ECONNABORTED { continue }; return }
                var user = uid_t(), group = gid_t()
                guard getpeereid(client, &user, &group) == 0, user == getuid() else { close(client); continue }
                queue.async { self.serve(client) }
            }
        }
    }

    private func serve(_ client: Int32) {
        defer { close(client) }
        var limit = timeval(tv_sec: 2, tv_usec: 0), on: Int32 = 1
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        var line = Data(), space = [UInt8](repeating: 0, count: 65_536)
        while line.last != 10, line.count < 400_000 {
            let count = read(client, &space, space.count)
            guard count > 0 else { break }
            line.append(contentsOf: space[..<count])
        }
        var answer: [String: Any]
        do {
            guard let request = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { throw Trouble("The request is unreadable.") }
            answer = try self.answer(request)
            answer["ok"] = true
        } catch { answer = ["ok": false, "problem": error.localizedDescription] }
        var data = (try? JSONSerialization.data(withJSONObject: answer)) ?? Data(#"{"ok":false,"problem":"The answer could not be written."}"#.utf8)
        data.append(10)
        data.withUnsafeBytes { bytes in
            var sent = 0
            while sent < bytes.count {
                let count = write(client, bytes.baseAddress! + sent, bytes.count - sent)
                guard count > 0 else { return }
                sent += count
            }
        }
    }

    private func answer(_ request: [String: Any]) throws -> [String: Any] {
        guard AXIsProcessTrusted() else { throw Trouble("Accessibility is switched off for Remote Codex Computer.") }
        if request["do"] as? String == "windows" { return ["windows": eyes.windows().map(\.json), "password": PasswordWindow.now != .closed] }
        guard let number = Hand.number(request["window"]).flatMap({ UInt32(exactly: $0) }), let pid = Hand.number(request["pid"]).flatMap({ Int32(exactly: $0) }) else { throw Trouble("The request is incomplete.") }
        guard let window = eyes.window(number, pid) else { throw Trouble("This window is gone.") }
        func map(_ layout: Eyes.Layout) -> [String: Any] { ["area": Eyes.json(layout.area), "width": layout.size.width, "height": layout.size.height] }
        switch request["do"] as? String {
        case "calm":
            let least = Hand.number(request["least"]) ?? 0.1, most = min(5, Hand.number(request["most"]) ?? 1)
            wait { await self.eyes.calm(window, least: least, most: most) }
            return ["loaded": eyes.isLoaded(window)]
        case "look":
            var picture: Result<(jpeg: Data, layout: Eyes.Layout), Error>?
            let isDone = DispatchSemaphore(value: 0)
            if request["picture"] as? Bool != false {
                // The picture and the elements come from different parts of macOS, so they are read at the same time.
                Task.detached { [eyes] in
                    do { picture = .success(try await eyes.picture(window)) } catch { picture = .failure(error) }
                    isDone.signal()
                }
            } else { isDone.signal() }
            var answer = window.json
            if let items = eyes.elements(window) { answer["items"] = items.map(\.json) }
            isDone.wait()
            switch picture {
            case .success(let shot): (answer["picture"], answer["map"]) = (shot.jpeg.base64EncodedString(), map(shot.layout))
            case .failure(let error): answer["blind"] = error.localizedDescription
            // Points in the last picture stay valid while the window has not moved.
            case nil: answer["map"] = (try? eyes.layout(window)).map(map)
            }
            return answer
        case "act":
            try hand.act(request, in: window)
            return [:]
        default: throw Trouble("Unknown request.")
        }
    }

    private func wait(_ work: @escaping () async -> Void) {
        let isDone = DispatchSemaphore(value: 0)
        Task.detached { await work(); isDone.signal() }
        isDone.wait()
    }
}
