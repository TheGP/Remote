import Foundation
import Network
import Testing
@testable import RemoteCodex

/// Greets like an SSH server. Then it hangs up, or it stays silent.
private final class FakeServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "fake.server")
    private var connections: [NWConnection] = []

    init(hangsUp: Bool) throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [self] connection in
            connections.append(connection)
            connection.start(queue: queue)
            connection.send(content: Data("SSH-2.0-Fake\r\n".utf8), completion: .contentProcessed { _ in
                if hangsUp { self.queue.asyncAfter(deadline: .now() + 0.2) { connection.cancel() } }
            })
        }
    }

    func start() async throws -> SSHTransport {
        try await withCheckedThrowingContinuation { (started: CheckedContinuation<Void, Error>) in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: listener.stateUpdateHandler = nil; started.resume()
                case .failed(let error): listener.stateUpdateHandler = nil; started.resume(throwing: error)
                default: break
                }
            }
            listener.start(queue: queue)
        }
        var profile = ServerProfile()
        (profile.host, profile.user, profile.port) = ("127.0.0.1", "someone", Int(listener.port?.rawValue ?? 0))
        return try SSHTransport(profile: profile, identities: [.generate()])
    }

    func stop() { queue.sync { listener.cancel(); connections.forEach { $0.cancel() } } }
}

/// swift-nio stops a debug build when a connection goes away without telling whoever waits for it. So these also fail by crashing.
@Suite(.serialized)
struct SignInTests {
    private func failure(of transport: SSHTransport) async -> (SSHFailure?, Duration) {
        let started = ContinuousClock.now
        var failure: SSHFailure?
        do { try await transport.authenticate() } catch { failure = error as? SSHFailure }
        let took = ContinuousClock.now - started
        // The connection is taken down shortly after that.
        try? await Task.sleep(for: .milliseconds(300))
        return (failure, took)
    }

    @Test func noticesAtOnceThatTheServerHungUp() async throws {
        let server = try FakeServer(hangsUp: true)
        defer { server.stop() }
        let (failure, took) = await failure(of: try await server.start())
        guard case .unreachable = failure else { Issue.record("Unexpected: \(String(describing: failure))"); return }
        #expect(took < .seconds(5))
    }

    @Test func survivesLeavingTheAppBeforeTheServerAnswers() async throws {
        let server = try FakeServer(hangsUp: false)
        defer { server.stop() }
        let transport = try await server.start()
        transport.close()
        #expect(await failure(of: transport).0 == .closed)
    }

    @Test func stopsAtOnceWhenTheAppIsLeftWhileSigningIn() async throws {
        let server = try FakeServer(hangsUp: false)
        defer { server.stop() }
        let transport = try await server.start()
        Task { try await Task.sleep(for: .milliseconds(300)); transport.close() }
        let (failure, took) = await failure(of: transport)
        #expect(failure != nil)
        #expect(took < .seconds(5))
    }
}
