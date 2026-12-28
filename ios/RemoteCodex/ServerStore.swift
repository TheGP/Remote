import Foundation

struct ServerProfile: Codable, Equatable, Identifiable {
    var id = UUID()
    var name = ""
    var host = ""
    var user = ""
    var port = 22
    /// The SHA-256 host key fingerprint the user confirmed. Empty until then.
    var fingerprint = ""
    var usesImportedKey = false

    var title: String { name.isEmpty ? host : name }
    var address: String { "\(user)@\(host)" + (port == 22 ? "" : ":\(port)") }
    var keyAccount: String { usesImportedKey ? "server-" + id.uuidString : IdentityStore.phoneAccount }
    /// IPv6 literals may be typed with brackets, which the resolver does not accept.
    var connectHost: String { host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")) }

    enum Invalid: LocalizedError {
        case host, user, port
        var errorDescription: String? {
            switch self {
            case .host: "Enter the server hostname or IP."
            case .user: "Enter the SSH username."
            case .port: "Enter an SSH port from 1 to 65535."
            }
        }
    }

    func validate() throws {
        guard host.wholeMatch(of: /[A-Za-z0-9_.:\[\]\-]{1,253}/) != nil, !host.hasPrefix("-") else { throw Invalid.host }
        guard user.wholeMatch(of: /[A-Za-z0-9_][A-Za-z0-9_.\-]{0,63}/) != nil else { throw Invalid.user }
        guard (1...65535).contains(port) else { throw Invalid.port }
    }
}

/// Saved servers and the one the chat page is using. Keys live in the Keychain.
@MainActor
final class ServerStore {
    private struct Saved: Codable { var servers: [ServerProfile] = []; var current: UUID? }
    private let defaults: UserDefaults
    private let key = "servers"
    private var saved: Saved

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        saved = defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(Saved.self, from: $0) } ?? Saved()
    }

    var servers: [ServerProfile] { saved.servers }
    var current: ServerProfile? { saved.servers.first { $0.id == saved.current } }

    func save(_ server: ServerProfile, makeCurrent: Bool = true) {
        if let index = saved.servers.firstIndex(where: { $0.id == server.id }) { saved.servers[index] = server }
        else { saved.servers.append(server) }
        if makeCurrent { saved.current = server.id }
        persist()
    }

    func select(_ server: ServerProfile) {
        saved.current = server.id
        persist()
    }

    func remove(_ server: ServerProfile) {
        saved.servers.removeAll { $0.id == server.id }
        if saved.current == server.id { saved.current = nil }
        if server.usesImportedKey { IdentityStore.delete(server.keyAccount) }
        persist()
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(saved) { defaults.set(data, forKey: key) }
    }
}
