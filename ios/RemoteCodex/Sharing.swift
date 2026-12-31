import CryptoKit
import Foundation
import Security

/// A place in the Keychain for a few named secrets.
protocol SecretStore {
    func read(_ account: String) throws -> Data?
    func write(_ data: Data, _ account: String) throws
    func delete(_ account: String)
}

struct Keychain: SecretStore {
    /// Stays on this iPhone and is never part of a backup.
    static let phone = Keychain(service: "com.thegp.remotecodex.ssh", isShared: false)
    /// iCloud Keychain carries it to the person's other devices, encrypted end to end. Only this app can read it there.
    static let shared = Keychain(service: "com.thegp.remotecodex.shared", isShared: true)

    let service: String
    let isShared: Bool

    private func query(_ account: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account, kSecAttrSynchronizable: isShared]
    }

    func read(_ account: String) throws -> Data? {
        var request = query(account)
        request[kSecReturnData] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw IdentityError.keychain(status) }
        return data
    }

    func write(_ data: Data, _ account: String) throws {
        let value: [CFString: Any] = [kSecValueData: data, kSecAttrAccessible: isShared ? kSecAttrAccessibleWhenUnlocked : kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var status = SecItemUpdate(query(account) as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(query(account).merging(value) { $1 } as CFDictionary, nil) }
        guard status == errSecSuccess else { throw IdentityError.keychain(status) }
    }

    func delete(_ account: String) { SecItemDelete(query(account) as CFDictionary) }
}

/// The keys this iPhone offers to a server: the one its owner's iPhones share, and its own.
struct KeyRing {
    static let own = "phone", adopted = "shared"
    var secrets: any SecretStore = Keychain.phone
    var defaults = UserDefaults.standard

    /// The key that last opened a server comes first.
    func identities() throws -> [SSHIdentity] {
        var keys: [SSHIdentity] = []
        for key in [try load(Self.adopted), try ownKey()] { if let key, !keys.contains(key) { keys.append(key) } }
        if let index = keys.firstIndex(where: isProven) { keys.insert(keys.remove(at: index), at: 0) }
        return keys
    }

    /// The key that a server has accepted from this iPhone.
    func proven() throws -> SSHIdentity? { try identities().first(where: isProven) }
    func accepted(_ key: SSHIdentity) { if !isProven(key) { defaults.set(Self.mark(key), forKey: "acceptedKey") } }

    /// Returns whether this is news.
    func adopt(_ key: SSHIdentity) throws -> Bool {
        if try load(Self.adopted) == key { return false }
        try secrets.write(JSONEncoder().encode(key), Self.adopted)
        return true
    }

    private func isProven(_ key: SSHIdentity) -> Bool { defaults.string(forKey: "acceptedKey") == Self.mark(key) }
    private func load(_ account: String) throws -> SSHIdentity? { try secrets.read(account).map { try JSONDecoder().decode(SSHIdentity.self, from: $0) } }
    private func ownKey() throws -> SSHIdentity {
        if let saved = try load(Self.own) { return saved }
        let created = SSHIdentity.generate()
        try secrets.write(JSONEncoder().encode(created), Self.own)
        return created
    }

    /// Recognizes a key without keeping any of it outside the Keychain.
    private static func mark(_ key: SSHIdentity) -> String { Data(SHA256.hash(data: Data("remote-codex:\(key.kind.rawValue):".utf8) + key.secret)).base64EncodedString() }
}

/// A value and when it last changed. No value means that it was deleted.
struct Dated<Value: Codable & Equatable>: Codable, Equatable {
    var value: Value?
    var changed: Date

    func newer(_ other: Self) -> Self { other.changed > changed ? other : self }
}

/// Everything besides the key. Two iPhones can both change it, and the latest change of each entry counts.
struct SharedThings: Codable, Equatable {
    var servers: [String: Dated<ServerProfile>] = [:]
    /// The chat page's settings, each as JSON.
    var settings: [String: Dated<String>] = [:]

    func merged(with other: Self) -> Self {
        SharedThings(servers: servers.merging(other.servers) { $0.newer($1) }, settings: settings.merging(other.settings) { $0.newer($1) })
    }
}

/// Keeps the servers, settings and key of a person's iPhones the same.
@MainActor
final class Sharing {
    struct News: Equatable { var key = false, servers = false, settings = false }
    enum Problem: LocalizedError {
        case unproven
        var errorDescription: String? {
            "Turn this on first on the iPhone that already reaches your Mac. Your other iPhones then get everything by themselves."
        }
    }

    private static let key = "key", things = "things"
    private let store: ServerStore
    private let cloud: any SecretStore
    let ring: KeyRing
    private(set) var isOn = false

    init(store: ServerStore, cloud: any SecretStore = Keychain.shared, ring: KeyRing = KeyRing()) {
        self.store = store
        self.cloud = cloud
        self.ring = ring
        store.onChange = { [weak self] in _ = self?.sync() }
    }

    /// Only a key that opens a server is worth sharing. Otherwise a new iPhone could replace the good key with its own.
    func turnOn() throws {
        guard let key = try ring.proven() else { throw Problem.unproven }
        try cloud.write(JSONEncoder().encode(key), Self.key)
        store.stamp()
        sync()
    }

    /// Every iPhone keeps what it has.
    func turnOff() {
        cloud.delete(Self.key)
        cloud.delete(Self.things)
        isOn = false
    }

    /// Takes over what the other iPhones changed, and gives them what changed here. A locked Keychain changes nothing.
    @discardableResult
    func sync() -> News {
        var news = News()
        do {
            guard let data = try cloud.read(Self.key) else { isOn = false; return news }
            let key = try JSONDecoder().decode(SSHIdentity.self, from: data)
            isOn = true
            news.key = try ring.adopt(key)
            let theirs = try cloud.read(Self.things).map { try JSONDecoder().decode(SharedThings.self, from: $0) }
            let mine = store.things, all = (theirs ?? SharedThings()).merged(with: mine)
            if all != theirs { try cloud.write(JSONEncoder().encode(all), Self.things) }
            if all != mine {
                news.servers = all.servers != mine.servers
                news.settings = all.settings != mine.settings
                store.take(all)
            }
        } catch { AwayTrace.note("sharing: " + error.localizedDescription) }
        return news
    }
}
