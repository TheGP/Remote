import AppKit

// Shows this Mac's screen to the Remote phone app.
//   --serve    waits for a phone. A launch agent keeps this running in the signed-in session.
//   --connect  joins standard input and output to it. The phone runs this over SSH.
// The socket belongs to this account only, so nothing listens on the network.

signal(SIGPIPE, SIG_IGN)
let arguments = Array(CommandLine.arguments.dropFirst())
let folder = FileManager.default.homeDirectoryForCurrentUser.appending(path: ".local/share/remote-codex-screen/run")
let path = arguments.dropFirst().first ?? folder.appending(path: "screen.sock").path

func fail(_ text: String) -> Never {
    FileHandle.standardError.write(Data((text + "\n").utf8))
    exit(1)
}

func address<Result>(_ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> Result) -> Result {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else { fail("The socket path is too long.") }
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
    return withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
}

func copy(from input: Int32, to output: Int32) {
    var space = [UInt8](repeating: 0, count: 128 * 1024)
    while true {
        let count = read(input, &space, space.count)
        if count < 0, errno == EINTR { continue }
        guard count > 0 else { return }
        var sent = 0
        while sent < count {
            let written = space.withUnsafeBytes { write(output, $0.baseAddress! + sent, count - sent) }
            if written < 0, errno == EINTR { continue }
            guard written > 0 else { return }
            sent += written
        }
    }
}

func connectToHelper() -> Never {
    let connection = socket(AF_UNIX, SOCK_STREAM, 0)
    guard address(path, { connect(connection, $0, $1) }) == 0 else { fail("The Remote Codex screen helper is not running. Sign in on the Mac’s own screen first.") }
    Thread.detachNewThread { copy(from: STDIN_FILENO, to: connection); exit(0) }
    copy(from: connection, to: STDOUT_FILENO)
    exit(0)
}

final class Server {
    private let isDemo: Bool
    private let queue = DispatchQueue(label: "screen.server")
    private var session: Session?
    init(isDemo: Bool) { self.isDemo = isDemo }

    func run() {
        try? FileManager.default.createDirectory(at: URL(filePath: path).deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        unlink(path)
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        umask(0o177)
        guard address(path, { bind(listener, $0, $1) }) == 0, listen(listener, 4) == 0 else { fail("The screen helper could not start: \(String(cString: strerror(errno)))") }
        Thread.detachNewThread { [self] in
            while true {
                let client = accept(listener, nil, nil)
                guard client >= 0 else { if errno == EINTR || errno == ECONNABORTED { continue }; fail("The screen helper stopped listening.") }
                var user = uid_t(), group = gid_t()
                guard getpeereid(client, &user, &group) == 0, user == getuid() else { close(client); continue }
                queue.async { [self] in
                    // The newest phone wins, so a lost connection never blocks the next one.
                    session?.end(because: "Another phone shows this Mac now.")
                    let next = Session(socket: client, source: isDemo ? Demo() : Capture())
                    let hadPermission = isDemo || CGPreflightScreenCaptureAccess()
                    next.onEnd = { [weak self, weak next] in
                        self?.queue.async {
                            if self?.session === next { self?.session = nil }
                            // macOS gives a new screen permission only to a new process. The launch agent starts one.
                            if !hadPermission { exit(0) }
                        }
                    }
                    session = next
                    next.run()
                }
            }
        }
    }
}

switch arguments.first {
case "--connect": connectToHelper()
case "--serve", "--demo":
    let isDemo = arguments.first == "--demo"
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let server = Server(isDemo: isDemo)
    server.run()
    if !isDemo {
        if !CGPreflightScreenCaptureAccess() { CGRequestScreenCaptureAccess() }
        if !Input.isAllowed { Input.ask() }
    }
    app.run()
default: fail("Usage: RemoteCodexScreen --serve | --connect | --demo [socket]")
}
