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
    var keyAccount: String { "server-" + id.uuidString }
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
    private struct Saved: Codable {
        var servers: [ServerProfile] = []
        var current: UUID?
        /// When each server last changed. A date without its server means that it was deleted. For the person's other iPhones.
        var dates: [String: Date]?
        var settings: [String: Dated<String>]?
    }
    /// Entries from before anything was shared. Every other change counts as newer.
    private static let old = Date(timeIntervalSince1970: 0)
    /// Something changed on this iPhone that the others should know.
    var onChange: () -> Void = {}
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
        let isNews = !saved.servers.contains(server)
        if let index = saved.servers.firstIndex(where: { $0.id == server.id }) { saved.servers[index] = server }
        else { saved.servers.append(server) }
        if makeCurrent { saved.current = server.id }
        if isNews { note(server.id) }
        persist()
        if isNews { onChange() }
    }

    func select(_ server: ServerProfile) {
        saved.current = server.id
        persist()
    }

    func remove(_ server: ServerProfile) {
        saved.servers.removeAll { $0.id == server.id }
        if saved.current == server.id { saved.current = nil }
        if server.usesImportedKey { IdentityStore.delete(server.keyAccount) }
        note(server.id)
        persist()
        onChange()
    }

    // MARK: For the other iPhones

    private func note(_ id: UUID, _ date: Date = .now) { saved.dates = (saved.dates ?? [:]).merging([id.uuidString: date]) { $1 } }

    var things: SharedThings {
        let dates = saved.dates ?? [:]
        var servers = dates.mapValues { Dated<ServerProfile>(value: nil, changed: $0) }
        for server in saved.servers { servers[server.id.uuidString] = Dated(value: server, changed: dates[server.id.uuidString] ?? Self.old) }
        return SharedThings(servers: servers, settings: saved.settings ?? [:])
    }

    func take(_ things: SharedThings) {
        let live = things.servers.values.compactMap(\.value)
        for server in saved.servers where server.usesImportedKey && !live.contains(where: { $0.id == server.id }) { IdentityStore.delete(server.keyAccount) }
        // This iPhone's own order stays. New ones follow by name.
        let known = saved.servers.compactMap { server in live.first { $0.id == server.id } }
        let new = live.filter { server in !known.contains { $0.id == server.id } }.sorted { ($0.title, $0.id.uuidString) < ($1.title, $1.id.uuidString) }
        saved.servers = known + new
        saved.dates = things.servers.mapValues(\.changed)
        saved.settings = things.settings
        if current == nil { saved.current = nil }
        persist()
    }

    /// What this iPhone has now is what the others should get.
    func stamp() {
        for server in saved.servers { note(server.id) }
        saved.settings = saved.settings?.mapValues { Dated(value: $0.value, changed: .now) }
        persist()
    }

    /// The page tells its settings when it loads and whenever the person changes one of them.
    func keep(settings: [String: String], isChange: Bool) {
        var all = saved.settings ?? [:]
        for (name, value) in settings where all[name]?.value != value {
            // A page that only just loaded must not undo what another iPhone changed.
            if isChange || all[name] == nil { all[name] = Dated(value: value, changed: isChange ? .now : Self.old) }
        }
        guard all != saved.settings ?? [:] else { return }
        saved.settings = all
        persist()
        onChange()
    }

    var settings: [String: String] { (saved.settings ?? [:]).compactMapValues(\.value) }

    private func persist() {
        if let data = try? JSONEncoder().encode(saved) { defaults.set(data, forKey: key) }
    }
}
