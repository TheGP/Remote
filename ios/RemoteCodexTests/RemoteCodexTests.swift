import CryptoKit
import Foundation
import NIOSSH
import Security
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

    @Test func importsAndReopensRSA() throws {
        let attributes = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeySizeInBits: 2048] as CFDictionary
        let key = try #require(SecKeyCreateRandomKey(attributes, nil))
        let der = try #require(SecKeyCopyExternalRepresentation(key, nil)) as Data
        let pem = "-----BEGIN RSA PRIVATE KEY-----\n" + der.base64EncodedString() + "\n-----END RSA PRIVATE KEY-----"
        // Wrap the generated PKCS#1 key in a PKCS#8 PrivateKeyInfo.
        func encoded(_ tag: UInt8, _ data: Data) -> Data {
            Data([tag, 0x82, UInt8(data.count >> 8), UInt8(truncatingIfNeeded: data.count)]) + data
        }
        let rsa = Data([2, 1, 0, 0x30, 13, 6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 13, 1, 1, 1, 5, 0])
        let pkcs8 = encoded(0x30, rsa + encoded(4, der))
        let generic = "-----BEGIN PRIVATE KEY-----\n" + pkcs8.base64EncodedString() + "\n-----END PRIVATE KEY-----"

        // The 2048-bit PKCS#1 sequence has a four-byte header followed by nine integers.
        var bytes = der.dropFirst(4)
        let parts = try (0..<9).map { _ -> Data in
            let tag = bytes.popFirst(), lengthByte = bytes.popFirst()
            try #require(tag == 2)
            let size = Int(try #require(lengthByte))
            let length = size < 128 ? size : bytes.prefix(size - 128).reduce(0) { $0 * 256 + Int($1) }
            if size >= 128 { bytes = bytes.dropFirst(size - 128) }
            defer { bytes = bytes.dropFirst(length) }
            return Data(bytes.prefix(length))
        }
        let ssh = openSSH(type: "ssh-rsa", fields: wire(parts[1], parts[2], parts[3], parts[8], parts[4], parts[5]))
        let expected = wire(Data("ssh-rsa".utf8), parts[2], parts[1]).base64EncodedString()
        for text in [pem, generic, ssh] {
            let identity = try SSHIdentity.parse(text)
            let decoded = try JSONDecoder().decode(SSHIdentity.self, from: JSONEncoder().encode(identity))
            #expect(try decoded.publicKeyLine(comment: "test") == "ssh-rsa " + expected + " test")
        }
        #expect(throws: IdentityError.self) { try SSHIdentity.parse(pem.replacingOccurrences(of: der.base64EncodedString(), with: "AAAA")) }
    }

    @Test func explainsKeysItCannotUse() {
        let encrypted = openSSH(type: "ssh-ed25519", fields: Data(), cipher: "aes256-ctr", kdf: "bcrypt")
        #expect { try SSHIdentity.parse(encrypted) } throws: { if case IdentityError.encrypted = $0 { true } else { false } }
        #expect(throws: IdentityError.self) { try SSHIdentity.parse(openSSH(type: "ssh-rsa", fields: Data())) }
        #expect { try SSHIdentity.parse("  ") } throws: { if case IdentityError.empty = $0 { true } else { false } }
        #expect(throws: IdentityError.self) { try SSHIdentity.parse("not a key") }
        #expect(throws: IdentityError.self) { try SSHIdentity.parse(String(openSSH(type: "ssh-ed25519", fields: Data()).prefix(80))) }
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
        #expect(html.contains("viewport-fit=cover") && html.contains("ios.css") && html.contains("android.js") && html.contains("controls.js"))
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
        let store = ServerStore(defaults: UserDefaults(suiteName: UUID().uuidString)!)
        let controller = ChatViewController(store: store, sharing: Sharing(store: store), away: AwayWatch(time: PhoneTime(), notices: PhoneNotices()))
        let web = try #require(controller.view.subviews.compactMap { $0 as? WKWebView }.first)
        controller.view.frame = CGRect(x: 0, y: 0, width: 375, height: 812)
        controller.view.layoutIfNeeded()
        for _ in 0..<100 {
            if try await web.evaluateJavaScript("!!window.agent?.mobile && !!document.querySelector('.mobile-settings')") as? Bool == true { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        let fits = try await web.evaluateJavaScript("""
        (function() {
            for (const id of ['open-find', 'conversation-info', 'mark-finished', 'conversation-note', 'connect'])
                document.getElementById(id).hidden = false;
            document.getElementById('conversation-note').dataset.empty = 'true';
            document.getElementById('connect').textContent = 'Connecting…';
            const finished = document.getElementById('mark-finished');
            const idleColor = getComputedStyle(finished, '::before').backgroundColor;
            finished.setAttribute('aria-pressed', 'true');
            const changed = getComputedStyle(finished, '::before').backgroundColor !== idleColor;
            const rect = selector => document.querySelector(selector).getBoundingClientRect();
            return changed && innerWidth === 375 && rect('#thread-path').width > 0 &&
                Math.max(rect('#thread-path').right, rect('.remote-badge').right) <= rect('#conversation-note').left &&
                rect('#conversation-note').right <= rect('#open-find').left && rect('#connect').right <= innerWidth;
        })()
        """)
        #expect(fits as? Bool == true)
        let ready = try await web.evaluateJavaScript("""
        (function() {
            const title = document.querySelector('#thread-title'), full = document.querySelector('#full-title');
            title.textContent = 'Long conversation title '.repeat(12);
            document.querySelector('.show-full-title').click();
            const readable = full.matches(':popover-open') && full.textContent === title.textContent;
            full.hidePopover();
            document.querySelector('#open-settings').click();
            return readable && !!window.agent?.mobile && !!window.remoteCodexIOS &&
              typeof crypto.randomUUID === 'function' && !!crypto.subtle &&
              typeof openRouterClient === 'function' && typeof shortcutFiles === 'function' &&
              typeof window.remoteCodexConnect === 'function' &&
              !!document.querySelector('.mobile-settings #logo-select') && document.querySelector('.mobile-settings').open;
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
