import CryptoKit
import Foundation
import NIOSSH
import Testing
import WebKit
@testable import RemoteCodex

private func wire(_ parts: Data...) -> Data {
    parts.reduce(into: Data()) { result, part in
        withUnsafeBytes(of: UInt32(part.count).bigEndian) { result.append(contentsOf: $0) }
        result.append(part)
    }
}

private func openSSH(type: String, fields: Data, cipher: String = "none", kdf: String = "none") -> String {
    let check = Data([1, 2, 3, 4, 1, 2, 3, 4])
    let inner = check + wire(Data(type.utf8)) + fields + wire(Data("comment".utf8)) + Data([1, 2, 3])
    let blob = Data("openssh-key-v1\0".utf8) + wire(Data(cipher.utf8), Data(kdf.utf8), Data()) + Data([0, 0, 0, 1]) + wire(Data(), inner)
    return "-----BEGIN OPENSSH PRIVATE KEY-----\n" + blob.base64EncodedString(options: [.lineLength64Characters, .endLineWithLineFeed]) + "\n-----END OPENSSH PRIVATE KEY-----\n"
}

struct IdentityTests {
    @Test func readsAnEd25519Key() throws {
        let key = Curve25519.Signing.PrivateKey()
        let fields = wire(key.publicKey.rawRepresentation, key.rawRepresentation + key.publicKey.rawRepresentation)
        let identity = try SSHIdentity.parse("\u{FEFF}\n" + openSSH(type: "ssh-ed25519", fields: fields) + "\n")
        #expect(identity == SSHIdentity(kind: .ed25519, secret: key.rawRepresentation))
    }

    @Test(arguments: [false, true]) func readsAnECDSAKeyWithEitherPadding(padded: Bool) throws {
        let key = P256.Signing.PrivateKey()
        let scalar = (padded ? Data([0]) : Data()) + key.rawRepresentation
        let text = openSSH(type: "ecdsa-sha2-nistp256", fields: wire(Data("nistp256".utf8), key.publicKey.x963Representation, scalar))
        #expect(try SSHIdentity.parse(text) == SSHIdentity(kind: .p256, secret: key.rawRepresentation))
    }

    @Test func readsAPEMKey() throws {
        let key = P384.Signing.PrivateKey()
        #expect(try SSHIdentity.parse(key.pemRepresentation) == SSHIdentity(kind: .p384, secret: key.rawRepresentation))
    }

    @Test func explainsKeysItCannotUse() {
        let encrypted = openSSH(type: "ssh-ed25519", fields: Data(), cipher: "aes256-ctr", kdf: "bcrypt")
        #expect { try SSHIdentity.parse(encrypted) } throws: { if case IdentityError.encrypted = $0 { true } else { false } }
        #expect { try SSHIdentity.parse(openSSH(type: "ssh-rsa", fields: Data())) } throws: { if case IdentityError.rsa = $0 { true } else { false } }
        #expect { try SSHIdentity.parse("  ") } throws: { if case IdentityError.empty = $0 { true } else { false } }
        #expect(throws: IdentityError.self) { try SSHIdentity.parse("not a key") }
        #expect(throws: IdentityError.self) { try SSHIdentity.parse(String(openSSH(type: "ssh-ed25519", fields: Data()).prefix(80))) }
    }

    @Test func keepsTheSamePhoneKey() throws {
        let line = try IdentityStore.phoneIdentity().publicKeyLine(comment: "test")
        #expect(line.hasPrefix("ssh-ed25519 "))
        #expect(try IdentityStore.phoneIdentity().publicKeyLine(comment: "test") == line)
    }
}

struct ServerTests {
    @Test func checksTheAddress() {
        var server = ServerProfile(host: "studio.local", user: "me")
        #expect(throws: Never.self) { try server.validate() }
        for host in ["", "-oProxyCommand=x", "a b", "host;rm"] {
            server.host = host
            #expect(throws: ServerProfile.Invalid.self) { try server.validate() }
        }
        #expect(ServerProfile(host: "[fd00::1]", user: "me").connectHost == "fd00::1")
    }

    @MainActor @Test func remembersServers() throws {
        let suite = "test-" + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let studio = ServerProfile(host: "studio.local", user: "me"), mini = ServerProfile(host: "mini.local", user: "me")
        let store = ServerStore(defaults: defaults)
        store.save(studio)
        store.save(mini)
        store.select(studio)
        let restored = ServerStore(defaults: defaults)
        #expect(restored.servers == [studio, mini])
        #expect(restored.current == studio)
        restored.remove(studio)
        #expect(restored.current == nil)
        #expect(ServerStore(defaults: defaults).servers == [mini])
    }
}

struct FoldTests {
    private let bounds = CGRect(x: 0, y: 0, width: 951, height: 669)

    @Test func readsTheFoldAxis() {
        let book = Fold(region: CGRect(x: 460, y: 0, width: 31, height: 669), in: bounds)
        #expect(book?.axis == .vertical && book?.start == 460 && book?.end == 491)
        let laptop = Fold(region: CGRect(x: 0, y: 320, width: 951, height: 29), in: bounds)
        #expect(laptop?.axis == .horizontal && laptop?.start == 320 && laptop?.end == 349)
    }

    @Test func ignoresAFoldOutsideTheView() {
        #expect(Fold(region: CGRect(x: 1200, y: 0, width: 30, height: 669), in: bounds) == nil)
        #expect(Fold(region: CGRect(x: 0, y: 0, width: 30, height: 669), in: bounds) == nil)
    }
}

struct WebAssetTests {
    private let assets = WebAssets()

    @Test func servesTheSharedPage() throws {
        let file = try #require(assets.file(for: WebAssets.page))
        let html = try String(contentsOf: file, encoding: .utf8)
        #expect(html.contains("viewport-fit=cover") && html.contains("ios.css") && html.contains("android.js"))
    }

    @Test(arguments: ["remotecodex://app/../Info.plist", "remotecodex://app/%2e%2e/Info.plist", "remotecodex://other/index.html", "https://app/index.html"])
    func refusesFilesOutsideThePage(url: String) throws {
        #expect(assets.file(for: try #require(URL(string: url))) == nil)
    }
}

struct FingerprintTests {
    @Test func matchesOpenSSH() throws {
        // GitHub publishes this host key and its fingerprint.
        let key = try NIOSSHPublicKey(openSSHPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl")
        #expect(hostFingerprint(key) == "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU")
    }
}

@MainActor
struct MobileBridgeTests {
    @Test func sharedPageStartsAndOpensSettings() async throws {
        let controller = ChatViewController(store: ServerStore(defaults: UserDefaults(suiteName: UUID().uuidString)!))
        let web = try #require(controller.view.subviews.compactMap { $0 as? WKWebView }.first)
        for _ in 0..<100 {
            if try await web.evaluateJavaScript("!!window.agent?.mobile && !!document.querySelector('.mobile-settings')") as? Bool == true { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        let ready = try await web.evaluateJavaScript("""
        (function() {
            document.querySelector('#open-settings').click();
            return !!window.agent?.mobile && !!window.remoteCodexIOS &&
              typeof crypto.randomUUID === 'function' && !!crypto.subtle &&
              typeof openRouterClient === 'function' && typeof shortcutFiles === 'function' &&
              typeof window.remoteCodexConnect === 'function' &&
              document.querySelector('.mobile-settings').open;
        })()
        """)
        #expect(ready as? Bool == true)
        controller.pause()
        controller.resume()
        let result = try await web.callAsyncJavaScript("""
        await window.agent.settings();
        const data = await window.agent.preferences();
        return { theme: data.theme, machines: !!document.querySelector('script[src="machines.js"]') };
        """, arguments: [:], in: nil, contentWorld: .page)
        let values = try #require(result as? [String: Any])
        #expect(values["theme"] as? String == "system")
        #expect(values["machines"] as? Bool == false)
    }

    @Test func resizesPhotoForTheMobileBridge() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
        defer { try? FileManager.default.removeItem(at: url) }
        let image = UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 400)).pngData { context in
            context.fill(CGRect(x: 0, y: 0, width: 1200, height: 400))
        }
        try image.write(to: url)
        let jpeg = try #require(MobileTools.photo(url))
        #expect(jpeg.count <= 300 * 1024)
        #expect(try #require(UIImage(data: jpeg)).size.width <= 2048)
    }
}
