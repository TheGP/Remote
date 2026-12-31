import CryptoKit
import Foundation
import NIOCore
import NIOPosix
import NIOSSH

let maxRequestBytes = 1024 * 1024
private let maxResponseBytes = 16 * 1024 * 1024
private let maxCompanionErrorBytes = 4096

/// Mac servers have a launcher with absolute paths, because a non-interactive SSH session there has no Node on its PATH.
private let companionCommand = #"""
exec /bin/sh -c 'base="$HOME/.local/share/remote-codex-android"; if [ -x "$base/relay" ]; then exec "$base/relay"; fi; export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"; if command -v remote-codex-android >/dev/null 2>&1; then exec remote-codex-android; fi; exec node "$base/app/android/companion/relay.cjs" "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/remote-codex-android/control.sock"'
"""#

/// The screen helper is a Mac app of its own, because macOS gives screen access to apps and not to SSH.
private let screenCommand = #"""
exec /bin/sh -c 'helper="$HOME/.local/share/remote-codex-screen/Remote Codex Screen.app/Contents/MacOS/RemoteCodexScreen"; if [ -x "$helper" ]; then exec "$helper" --connect; fi; if [ "$(uname -s)" != Darwin ]; then echo "The live screen works with Macs only." >&2; else echo "The screen helper is not installed on this Mac." >&2; fi; exit 127'
"""#

enum SSHFailure: LocalizedError, Equatable {
    case untrusted(fingerprint: String)
    case rejected(user: String)
    case unreachable(String)
    case closed
    case requestTooLarge

    var errorDescription: String? {
        switch self {
        case .untrusted: "Confirm the SSH server’s identity."
        case .rejected(let user): "The server did not accept this key for \(user). Add the iPhone’s public key to that account’s authorized_keys file."
        case .unreachable(let reason): reason
        case .closed: "The SSH connection is closed."
        case .requestTooLarge: "The mobile request is too large."
        }
    }
}

func hostFingerprint(_ key: NIOSSHPublicKey) -> String {
    let parts = String(openSSHPublicKey: key).split(separator: " ")
    let blob = parts.count > 1 ? Data(base64Encoded: String(parts[1])) ?? Data() : Data()
    return "SHA256:" + Data(SHA256.hash(data: blob)).base64EncodedString().replacingOccurrences(of: "=", with: "")
}

/// One SSH connection running the companion relay. Requests and responses are lines of JSON.
final class SSHTransport: @unchecked Sendable {
    private let profile: ServerProfile
    private let identities: [SSHIdentity]
    private let keys: [NIOSSHPrivateKey]
    private let group = MultiThreadedEventLoopGroup.singleton
    private let lock = NSLock()
    private var connection: Channel?
    private var exec: Channel?
    private var isClosed = false
    private var opened: SSHIdentity?

    /// Offers the keys one after the other.
    init(profile: ServerProfile, identities: [SSHIdentity]) throws {
        try profile.validate()
        self.profile = profile
        self.identities = identities
        keys = try identities.map { try $0.privateKey() }
    }

    /// The key that the server accepted.
    var accepted: SSHIdentity? { lock.withLock { opened } }

    /// Checks the server's identity and signs in.
    func authenticate() async throws {
        let loop = group.next()
        let signedIn = loop.makePromise(of: Void.self)
        let login = LoginState(user: profile.user, keys: keys, trusted: profile.fingerprint)
        let channel: Channel
        do {
            channel = try await ClientBootstrap(group: loop)
                .connectTimeout(.seconds(12))
                .channelOption(ChannelOptions.socket(SocketOptionLevel(SOL_SOCKET), SO_KEEPALIVE), value: 1)
                .channelOption(ChannelOptions.socket(SocketOptionLevel(IPPROTO_TCP), TCP_KEEPALIVE), value: 15)
                .channelOption(ChannelOptions.socket(SocketOptionLevel(IPPROTO_TCP), TCP_KEEPINTVL), value: 8)
                .channelOption(ChannelOptions.socket(SocketOptionLevel(IPPROTO_TCP), TCP_KEEPCNT), value: 2)
                .channelOption(ChannelOptions.socket(SocketOptionLevel(IPPROTO_TCP), TCP_NODELAY), value: 1)
                .channelInitializer { channel in
                    channel.eventLoop.makeCompletedFuture {
                        let handler = NIOSSHHandler(
                            role: .client(.init(userAuthDelegate: login, serverAuthDelegate: login)),
                            allocator: channel.allocator, inboundChildChannelInitializer: nil)
                        try channel.pipeline.syncOperations.addHandlers([handler, LoginHandler(login: login, signedIn: signedIn)])
                    }
                }
                .connect(host: profile.connectHost, port: profile.port).get()
        } catch {
            signedIn.fail(error)
            throw SSHFailure.unreachable("Could not reach \(profile.host) on port \(profile.port). Check that the server is on and this iPhone can reach its network.")
        }
        // A weak phone signal can take this long. Starting over would only take longer.
        let timeout = loop.scheduleTask(in: .seconds(35)) {
            signedIn.fail(SSHFailure.unreachable("The SSH server did not finish signing in."))
            channel.close(promise: nil)
        }
        defer { timeout.cancel() }
        guard adopt(channel) else { channel.close(promise: nil); throw SSHFailure.closed }
        do { try await signedIn.futureResult.get() }
        catch { channel.close(promise: nil); throw error }
        if let index = try? await loop.submit({ login.offered - 1 }).get(), identities.indices.contains(index) { lock.withLock { opened = identities[index] } }
    }

    func open(onLine: @escaping @Sendable (String) -> Void, onClosed: @escaping @Sendable (String) -> Void) async throws {
        try await run(companionCommand, failure: "SSH connected, but the companion command could not start.") { CompanionHandler(onLine: onLine, onClosed: onClosed) }
    }

    /// Runs the screen helper on this connection instead of the companion.
    func openScreen(onData: @escaping @Sendable (Data) -> Void, onClosed: @escaping @Sendable (String?) -> Void) async throws {
        try await run(screenCommand, failure: "SSH connected, but the screen helper could not start.") { ScreenHandler(onData: onData, onClosed: onClosed) }
    }

    private func run(_ command: String, failure: String, _ handler: @escaping @Sendable () -> any ChannelHandler) async throws {
        try await authenticate()
        guard let connection = lock.withLock({ connection }) else { throw SSHFailure.closed }
        let child = connection.eventLoop.makePromise(of: Channel.self)
        connection.eventLoop.execute {
            do {
                let ssh = try connection.pipeline.syncOperations.handler(type: NIOSSHHandler.self)
                ssh.createChannel(child) { channel, _ in
                    channel.eventLoop.makeCompletedFuture {
                        try channel.pipeline.syncOperations.addHandler(handler())
                    }
                }
            } catch { child.fail(error) }
        }
        do {
            let channel = try await child.futureResult.get()
            guard lock.withLock({ if isClosed { return false }; exec = channel; return true }) else { throw SSHFailure.closed }
            try await channel.triggerUserOutboundEvent(SSHChannelRequestEvent.ExecRequest(command: command, wantReply: false)).get()
        } catch {
            close()
            throw SSHFailure.unreachable(failure)
        }
    }

    /// Throws before anything is written. `completion` reports a write that was interrupted.
    func send(_ line: String, completion: @escaping @Sendable (Error?) -> Void) throws {
        guard !line.contains("\n"), line.utf8.count <= maxRequestBytes else { throw SSHFailure.requestTooLarge }
        guard let channel = lock.withLock({ exec }), channel.isActive else { throw SSHFailure.closed }
        var buffer = channel.allocator.buffer(capacity: line.utf8.count + 1)
        buffer.writeString(line)
        buffer.writeInteger(UInt8(ascii: "\n"))
        channel.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(buffer))).whenComplete { result in
            if case .failure(let error) = result { completion(error) } else { completion(nil) }
        }
    }

    /// Bytes for the screen helper. A closed connection reports itself, so nothing is thrown here.
    func send(_ data: Data) {
        guard let channel = lock.withLock({ exec }), channel.isActive else { return }
        channel.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(channel.allocator.buffer(bytes: data))), promise: nil)
    }

    func close() {
        let channel = lock.withLock { isClosed = true; defer { connection = nil; exec = nil }; return connection }
        channel?.close(promise: nil)
    }

    private func adopt(_ channel: Channel) -> Bool {
        lock.withLock { if isClosed { return false }; connection = channel; return true }
    }
}

/// Offers the keys to a server whose host key matches the confirmed fingerprint. Used only on its event loop.
extension SSHTransport: ScreenLink, LineLink {}

private final class LoginState: NIOSSHClientUserAuthenticationDelegate, NIOSSHClientServerAuthenticationDelegate, @unchecked Sendable {
    private let user: String
    private let keys: [NIOSSHPrivateKey]
    private let trusted: String
    private(set) var offered = 0
    private(set) var failure: SSHFailure?

    init(user: String, keys: [NIOSSHPrivateKey], trusted: String) {
        self.user = user
        self.keys = keys
        self.trusted = trusted
    }

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        let actual = hostFingerprint(hostKey)
        if actual == trusted { validationCompletePromise.succeed(()); return }
        let error = SSHFailure.untrusted(fingerprint: actual)
        failure = error
        validationCompletePromise.fail(error)
    }

    func nextAuthenticationType(availableMethods: NIOSSHAvailableUserAuthenticationMethods,
                                nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>) {
        guard offered < keys.count, availableMethods.contains(.publicKey) else {
            let error = SSHFailure.rejected(user: user)
            failure = error
            nextChallengePromise.fail(error)
            return
        }
        nextChallengePromise.succeed(.init(username: user, serviceName: "", offer: .privateKey(.init(privateKey: keys[offered]))))
        offered += 1
    }
}

private final class LoginHandler: ChannelInboundHandler {
    typealias InboundIn = Any
    private let login: LoginState
    private let signedIn: EventLoopPromise<Void>

    init(login: LoginState, signedIn: EventLoopPromise<Void>) {
        self.login = login
        self.signedIn = signedIn
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is UserAuthSuccessEvent { signedIn.succeed(()) }
        context.fireUserInboundEventTriggered(event)
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        signedIn.fail(login.failure ?? .unreachable("The SSH connection failed. \(error)"))
        context.close(promise: nil)
    }

    /// swift-nio-ssh keeps to itself that the connection ended. This is called every time, and does nothing after signing in.
    func handlerRemoved(context: ChannelHandlerContext) {
        signedIn.fail(login.failure ?? .unreachable("The server closed the SSH connection while signing in."))
    }
}

private final class ScreenHandler: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData
    private let onData: @Sendable (Data) -> Void
    private var onClosed: (@Sendable (String?) -> Void)?
    private var errors = Data()

    init(onData: @escaping @Sendable (Data) -> Void, onClosed: @escaping @Sendable (String?) -> Void) {
        self.onData = onData
        self.onClosed = onClosed
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let message = unwrapInboundIn(data)
        guard case .byteBuffer(let buffer) = message.data else { return }
        if message.type == .stdErr { errors.append(contentsOf: buffer.readableBytesView.prefix(maxCompanionErrorBytes - errors.count)) }
        else { onData(Data(buffer.readableBytesView)) }
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) { context.close(promise: nil) }

    func channelInactive(context: ChannelHandlerContext) {
        let line = String(decoding: errors, as: UTF8.self).split(whereSeparator: \.isNewline).last.map(String.init)
        onClosed?(line)
        onClosed = nil
        context.fireChannelInactive()
    }
}

private final class CompanionHandler: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData
    private let onLine: @Sendable (String) -> Void
    private var onClosed: (@Sendable (String) -> Void)?
    private var line = Data()
    private var errors = Data()
    private var receivedLine = false
    private var exitStatus: Int?
    private var failure: String?

    init(onLine: @escaping @Sendable (String) -> Void, onClosed: @escaping @Sendable (String) -> Void) {
        self.onLine = onLine
        self.onClosed = onClosed
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let message = unwrapInboundIn(data)
        guard case .byteBuffer(let buffer) = message.data else { return }
        if message.type == .stdErr {
            errors.append(contentsOf: buffer.readableBytesView.prefix(maxCompanionErrorBytes - errors.count))
            return
        }
        var rest = buffer.readableBytesView
        while let end = rest.firstIndex(of: UInt8(ascii: "\n")) {
            line.append(contentsOf: rest[..<end])
            receivedLine = true
            onLine(String(decoding: line, as: UTF8.self))
            line.removeAll(keepingCapacity: line.count < 1 << 20)
            rest = rest[rest.index(after: end)...]
        }
        guard line.count + rest.count <= maxResponseBytes else {
            failure = "Mobile server response exceeds its limit."
            context.close(promise: nil)
            return
        }
        line.append(contentsOf: rest)
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if let status = event as? SSHChannelRequestEvent.ExitStatus { exitStatus = status.exitStatus }
        context.fireUserInboundEventTriggered(event)
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        failure = failure ?? "The SSH connection was interrupted."
        context.close(promise: nil)
    }

    func channelInactive(context: ChannelHandlerContext) {
        let report = onClosed
        onClosed = nil
        report?(closingMessage())
        context.fireChannelInactive()
    }

    private func closingMessage() -> String {
        let text = String(decoding: errors, as: UTF8.self).replacing(/\u{1b}\[[0-?]*[ -\/]*[@-~]/, with: "")
        let details = text.split(whereSeparator: \.isNewline)
            .map { String(String.UnicodeScalarView($0.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) })).trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        if details.contains(where: { $0.contains("companion is unavailable") }) {
            return "SSH connected, but the companion is not running on the server."
        }
        if details.contains(where: { $0.contains("Cannot find module") && $0.contains("relay.cjs") || $0.contains("node: not found") || $0.contains("node: command not found") }) {
            return "SSH connected, but the Remote companion is not installed for this account. On a Mac, run “npm run companion:mac” in the Remote folder."
        }
        let summary = receivedLine ? "The companion connection closed." : "SSH connected, but the companion closed before responding."
        var explanation = String(details.prefix(4).joined(separator: "\n").prefix(800))
        if explanation.isEmpty { explanation = failure ?? "" }
        if explanation.isEmpty, let exitStatus, exitStatus > 0 { explanation = "Remote command exited with code \(exitStatus)." }
        return explanation.isEmpty ? summary : summary + "\n" + explanation
    }
}
