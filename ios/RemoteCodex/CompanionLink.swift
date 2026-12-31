import Foundation

/// A connection that carries one JSON message per line.
protocol LineLink: AnyObject {
    func open(onLine: @escaping @Sendable (String) -> Void, onClosed: @escaping @Sendable (String) -> Void) async throws
    func send(_ line: String, completion: @escaping @Sendable (Error?) -> Void) throws
    func close()
}

/// Talks to the companion without the chat page.
@MainActor
final class CompanionLink {
    struct Refused: LocalizedError { let errorDescription: String? }

    var onNotification: ([String: Any]) -> Void = { _ in }
    private let link: any LineLink
    private let patience: Duration
    private var waiting: [Int: CheckedContinuation<Any, Error>] = [:]
    private var sequence = 0
    private(set) var isClosed = false

    init(_ link: any LineLink, patience: Duration = .seconds(20)) {
        self.link = link
        self.patience = patience
    }

    func open() async throws {
        // Lines arrive on the connection's event loop. The main queue keeps their order.
        try await link.open(onLine: { [weak self] line in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.received(line) } }
        }, onClosed: { [weak self] _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.close() } }
        })
        _ = try await request("initialize", ["protocol": 1])
    }

    func rpc(_ method: String, _ params: [String: Any], provider: String) async throws -> [String: Any] {
        try await request("rpc", ["method": method, "params": params, "provider": provider]) as? [String: Any] ?? [:]
    }

    private func request(_ method: String, _ params: [String: Any]) async throws -> Any {
        guard !isClosed else { throw SSHFailure.closed }
        sequence += 1
        let id = sequence
        let line = String(decoding: try JSONSerialization.data(withJSONObject: ["id": id, "method": method, "params": params]), as: UTF8.self)
        let timeout = Task { [weak self, patience] in
            try await Task.sleep(for: patience)
            self?.finish(id, .failure(SSHFailure.unreachable("The companion did not respond.")))
        }
        defer { timeout.cancel() }
        return try await withCheckedThrowingContinuation { answer in
            waiting[id] = answer
            do {
                try link.send(line) { [weak self] error in
                    guard let error else { return }
                    DispatchQueue.main.async { MainActor.assumeIsolated { self?.finish(id, .failure(error)) } }
                }
            } catch { finish(id, .failure(error)) }
        }
    }

    private func finish(_ id: Int, _ result: Result<Any, Error>) { waiting.removeValue(forKey: id)?.resume(with: result) }

    private func received(_ line: String) {
        guard let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { return }
        if let notification = message["notification"] as? [String: Any] {
            onNotification(notification)
        } else if let id = message["id"] as? Int {
            if let error = message["error"] as? String { finish(id, .failure(Refused(errorDescription: error))) }
            else { finish(id, .success(message["result"] ?? NSNull())) }
        }
    }

    func close() {
        guard !isClosed else { return }
        isClosed = true
        link.close()
        for id in Array(waiting.keys) { finish(id, .failure(SSHFailure.closed)) }
    }
}
