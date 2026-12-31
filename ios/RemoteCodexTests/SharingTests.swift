import Foundation
import Testing
@testable import RemoteCodex

/// What two iPhones see of one iCloud Keychain.
private final class Cloud: SecretStore {
    var secrets: [String: Data] = [:]
    var isLocked = false
    var writes = 0
    func read(_ account: String) throws -> Data? { if isLocked { throw CocoaError(.fileReadNoPermission) }; return secrets[account] }
    func write(_ data: Data, _ account: String) throws { if isLocked { throw CocoaError(.fileWriteNoPermission) }; secrets[account] = data; writes += 1 }
    func delete(_ account: String) { secrets[account] = nil }
}

@MainActor private final class Phone {
    let store: ServerStore, ring: KeyRing, sharing: Sharing, defaults: UserDefaults
    init(_ cloud: Cloud) {
        defaults = UserDefaults(suiteName: "test-" + UUID().uuidString)!
        store = ServerStore(defaults: defaults)
        ring = KeyRing(secrets: Cloud(), defaults: defaults)
        sharing = Sharing(store: store, cloud: cloud, ring: ring)
    }
}

@MainActor struct SharingTests {
    private let cloud = Cloud()
    private let studio = ServerProfile(name: "Studio", host: "studio.local", user: "me", fingerprint: "SHA256:a")

    /// An iPhone that already reaches its Mac.
    private func working() throws -> Phone {
        let phone = Phone(cloud)
        phone.store.save(studio)
        phone.ring.accepted(try phone.ring.identities()[0])
        return phone
    }

    @Test func aNewPhoneGetsEverything() throws {
        let old = try working(), new = Phone(cloud)
        old.store.keep(settings: ["theme": "\"dark\""], isChange: false)
        #expect(new.sharing.sync() == Sharing.News())
        try old.sharing.turnOn()
        #expect(new.sharing.sync() == Sharing.News(key: true, servers: true, settings: true))
        #expect(new.store.servers == [studio])
        #expect(new.store.settings == ["theme": "\"dark\""])
        #expect(new.sharing.isOn)
        // Its own key stays as a second try, for servers that only know that one.
        #expect(try new.ring.identities().first == old.ring.identities().first)
        #expect(try new.ring.identities().count == 2)
        #expect(try old.ring.identities().count == 1)
        let writes = cloud.writes
        #expect(new.sharing.sync() == Sharing.News())
        #expect(old.sharing.sync() == Sharing.News())
        #expect(cloud.writes == writes)
    }

    @Test func aKeyThatOpensNothingIsNeverShared() throws {
        let new = Phone(cloud)
        new.store.save(studio)
        #expect(throws: Sharing.Problem.self) { try new.sharing.turnOn() }
        #expect(cloud.secrets.isEmpty)
    }

    @Test func aPhoneNeverLosesTheKeyThatWorks() throws {
        let one = try working(), other = try working()
        let key = try one.ring.identities()[0]
        try one.sharing.turnOn()
        try other.sharing.turnOn()
        one.sharing.sync()
        #expect(try one.ring.identities().first == key)
        #expect(try one.ring.identities().count == 2)
    }

    @Test func theLatestChangeCounts() throws {
        let one = try working(), other = Phone(cloud)
        // The other iPhone already had the same server under an older name, and default settings.
        var before = studio
        before.name = "Old"
        other.defaults.set(try JSONEncoder().encode(["servers": [before]]), forKey: "servers")
        let restored = ServerStore(defaults: other.defaults), sharing = Sharing(store: restored, cloud: cloud, ring: other.ring)
        restored.keep(settings: ["theme": "\"system\""], isChange: false)
        one.store.keep(settings: ["theme": "\"dark\""], isChange: false)
        try one.sharing.turnOn()
        sharing.sync()
        #expect(restored.servers == [studio])
        #expect(restored.settings["theme"] == "\"dark\"")
        // A page that loads with old values changes nothing, but the person does.
        restored.keep(settings: ["theme": "\"system\""], isChange: false)
        #expect(one.sharing.sync() == Sharing.News())
        restored.keep(settings: ["theme": "\"light\""], isChange: true)
        #expect(one.sharing.sync() == Sharing.News(settings: true))
        #expect(one.store.settings["theme"] == "\"light\"")
        let mini = ServerProfile(name: "Mini", host: "mini.local", user: "me")
        restored.save(mini)
        one.store.remove(studio)
        sharing.sync()
        one.sharing.sync()
        #expect(one.store.servers == [mini])
        #expect(restored.servers == [mini])
        #expect(one.store.current == nil)
    }

    @Test func stoppingKeepsWhatEachPhoneHas() throws {
        let old = try working(), new = Phone(cloud)
        try old.sharing.turnOn()
        new.sharing.sync()
        old.sharing.turnOff()
        #expect(cloud.secrets.isEmpty)
        new.sharing.sync()
        #expect(!new.sharing.isOn)
        #expect(new.store.servers == [studio])
        #expect(try new.ring.identities().first == old.ring.identities().first)
        new.store.remove(studio)
        #expect(cloud.secrets.isEmpty)
        #expect(old.store.servers == [studio])
    }

    @Test func aLockedKeychainChangesNothing() throws {
        let old = try working(), new = Phone(cloud)
        try old.sharing.turnOn()
        new.sharing.sync()
        cloud.isLocked = true
        #expect(new.sharing.sync() == Sharing.News())
        #expect(new.sharing.isOn)
        #expect(new.store.servers == [studio])
    }
}
