import CryptoKit
import Foundation
import NIOSSH
import Security

let maxPrivateKeyBytes = 64 * 1024

enum IdentityError: LocalizedError {
    case empty, tooLarge, invalid, encrypted, rsa, unsupported(String), keychain(OSStatus)

    var errorDescription: String? {
        switch self {
        case .empty: "Paste an SSH private key."
        case .tooLarge: "The private key is too large."
        case .invalid: "Enter a valid SSH private key."
        case .encrypted: "This key has a passphrase, which the iPhone app cannot open yet. Use this iPhone’s own key instead."
        case .rsa: "RSA keys are not supported on iPhone. Use an Ed25519 key or this iPhone’s own key."
        case .unsupported(let type): "The key type \(type) is not supported. Use an Ed25519 key or this iPhone’s own key."
        case .keychain(let status): "Could not use the iPhone’s Keychain (\(status))."
        }
    }
}

/// A private key in the form it is stored in the Keychain.
struct SSHIdentity: Codable, Equatable {
    enum Kind: String, Codable { case ed25519, p256, p384, p521 }

    let kind: Kind
    let secret: Data

    static func generate() -> SSHIdentity {
        SSHIdentity(kind: .ed25519, secret: Curve25519.Signing.PrivateKey().rawRepresentation)
    }

    func privateKey() throws -> NIOSSHPrivateKey {
        switch kind {
        case .ed25519: NIOSSHPrivateKey(ed25519Key: try Curve25519.Signing.PrivateKey(rawRepresentation: secret))
        case .p256: NIOSSHPrivateKey(p256Key: try P256.Signing.PrivateKey(rawRepresentation: secret))
        case .p384: NIOSSHPrivateKey(p384Key: try P384.Signing.PrivateKey(rawRepresentation: secret))
        case .p521: NIOSSHPrivateKey(p521Key: try P521.Signing.PrivateKey(rawRepresentation: secret))
        }
    }

    func publicKeyLine(comment: String) throws -> String {
        String(openSSHPublicKey: try privateKey().publicKey) + " " + comment
    }

    static func parse(_ text: String) throws -> SSHIdentity {
        let key = text.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}")))
        guard !key.isEmpty else { throw IdentityError.empty }
        guard key.utf8.count < maxPrivateKeyBytes else { throw IdentityError.tooLarge }
        if key.contains("BEGIN RSA PRIVATE KEY") { throw IdentityError.rsa }
        if key.contains("ENCRYPTED") { throw IdentityError.encrypted }
        if key.contains("BEGIN OPENSSH PRIVATE KEY") { return try parseOpenSSH(key) }
        if let value = try? P256.Signing.PrivateKey(pemRepresentation: key) { return .init(kind: .p256, secret: value.rawRepresentation) }
        if let value = try? P384.Signing.PrivateKey(pemRepresentation: key) { return .init(kind: .p384, secret: value.rawRepresentation) }
        if let value = try? P521.Signing.PrivateKey(pemRepresentation: key) { return .init(kind: .p521, secret: value.rawRepresentation) }
        throw IdentityError.invalid
    }

    private static func parseOpenSSH(_ text: String) throws -> SSHIdentity {
        let body = text.split(whereSeparator: \.isNewline).filter { !$0.hasPrefix("-----") }.joined()
        guard let data = Data(base64Encoded: body, options: .ignoreUnknownCharacters) else { throw IdentityError.invalid }
        let magic = Data("openssh-key-v1\0".utf8)
        guard data.starts(with: magic) else { throw IdentityError.invalid }
        var outer = WireReader(data.dropFirst(magic.count))
        let cipher = try outer.string(), kdf = try outer.string()
        _ = try outer.bytes()
        guard cipher == "none", kdf == "none" else { throw IdentityError.encrypted }
        guard try outer.uint32() == 1 else { throw IdentityError.invalid }
        _ = try outer.bytes()
        var inner = WireReader(try outer.bytes())
        guard try inner.uint32() == inner.uint32() else { throw IdentityError.invalid }
        let type = try inner.string()
        switch type {
        case "ssh-ed25519":
            let publicKey = try inner.bytes(), secret = try inner.bytes()
            guard secret.count == 64, let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: secret.prefix(32)),
                  key.publicKey.rawRepresentation == publicKey else { throw IdentityError.invalid }
            return .init(kind: .ed25519, secret: Data(secret.prefix(32)))
        case "ecdsa-sha2-nistp256": return try ecdsa(&inner, .p256, size: 32)
        case "ecdsa-sha2-nistp384": return try ecdsa(&inner, .p384, size: 48)
        case "ecdsa-sha2-nistp521": return try ecdsa(&inner, .p521, size: 66)
        case "ssh-rsa": throw IdentityError.rsa
        default: throw IdentityError.unsupported(type)
        }
    }

    private static func ecdsa(_ reader: inout WireReader, _ kind: Kind, size: Int) throws -> SSHIdentity {
        _ = try reader.bytes()
        _ = try reader.bytes()
        // An SSH mpint drops leading zeroes and adds one when the top bit is set.
        let scalar = try reader.bytes().drop { $0 == 0 }
        guard scalar.count <= size else { throw IdentityError.invalid }
        let identity = SSHIdentity(kind: kind, secret: Data(repeating: 0, count: size - scalar.count) + scalar)
        guard (try? identity.privateKey()) != nil else { throw IdentityError.invalid }
        return identity
    }
}

private struct WireReader {
    private var data: Data

    init(_ data: Data) { self.data = Data(data) }

    mutating func uint32() throws -> UInt32 {
        guard data.count >= 4 else { throw IdentityError.invalid }
        let value = data.prefix(4).reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
        data = Data(data.dropFirst(4))
        return value
    }

    mutating func bytes() throws -> Data {
        let length = Int(try uint32())
        guard length <= data.count else { throw IdentityError.invalid }
        let value = Data(data.prefix(length))
        data = Data(data.dropFirst(length))
        return value
    }

    mutating func string() throws -> String {
        guard let value = String(data: try bytes(), encoding: .utf8) else { throw IdentityError.invalid }
        return value
    }
}

/// Private keys stay on this device and are never part of a backup.
enum IdentityStore {
    private static let service = "com.thegp.remotecodex.ssh"
    static let phoneAccount = "phone"

    private static func query(_ account: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account]
    }

    static func load(_ account: String) throws -> SSHIdentity? {
        try data(account).map { try JSONDecoder().decode(SSHIdentity.self, from: $0) }
    }

    static func data(_ account: String) throws -> Data? {
        var request = query(account)
        request[kSecReturnData] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw IdentityError.keychain(status) }
        return data
    }

    static func save(_ identity: SSHIdentity, account: String) throws {
        try saveData(JSONEncoder().encode(identity), account: account)
    }

    static func saveData(_ data: Data, account: String) throws {
        let value: [CFString: Any] = [
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        var status = SecItemUpdate(query(account) as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query(account).merging(value) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw IdentityError.keychain(status) }
    }

    static func delete(_ account: String) { SecItemDelete(query(account) as CFDictionary) }

    static func phoneIdentity() throws -> SSHIdentity {
        if let saved = try load(phoneAccount) { return saved }
        let created = SSHIdentity.generate()
        try save(created, account: phoneAccount)
        return created
    }
}
