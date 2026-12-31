import SwiftUI
import UIKit
import UniformTypeIdentifiers

enum TrustPrompt {
    static func title(_ profile: ServerProfile) -> String {
        profile.fingerprint.isEmpty ? "Trust This Server?" : "Server Identity Changed"
    }

    static func message(_ profile: ServerProfile, _ fingerprint: String) -> String {
        profile.fingerprint.isEmpty
            ? "Check that this matches the SSH fingerprint of \(profile.host).\n\n\(fingerprint)"
            : "The identity of \(profile.host) changed. Check the new fingerprint on the server before you trust it.\n\nPrevious\n\(profile.fingerprint)\n\nNew\n\(fingerprint)"
    }
}

/// The saved Macs and servers. `onDone` receives whether the chat page has to reconnect.
struct ServersView: View {
    let store: ServerStore
    let sharing: Sharing
    let onDone: (Bool) -> Void
    @State private var servers: [ServerProfile] = []
    @State private var current: UUID?
    @State private var path: [ServerProfile] = []
    @State private var changed = false
    @State private var isShared = false
    @State private var stops = false
    @State private var problem: String?

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if !servers.isEmpty {
                    Section {
                        ForEach(servers) { server in row(server) }
                    } footer: {
                        Text("Tap a server to chat with the agent running there.")
                    }
                }
                Section {
                    NavigationLink(value: ServerProfile()) { Label("Add Mac or Server", systemImage: "plus") }
                } footer: {
                    if servers.isEmpty {
                        Text("Your code and commands run on that computer. This iPhone connects to it over SSH.")
                    }
                }
                Section {
                    Toggle("Share with My iPhones", isOn: Binding(get: { isShared }, set: { $0 ? share() : (stops = true) }))
                        .confirmationDialog("Stop sharing?", isPresented: $stops, titleVisibility: .visible) {
                            Button("Stop Sharing", role: .destructive) {
                                sharing.turnOff()
                                refresh()
                            }
                        } message: { Text("Your iPhones keep the servers, settings and key they have now. Changes are no longer shared.") }
                    if let problem { Label(problem, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
                } footer: {
                    Text(isShared
                        ? "Your servers, settings and the key that opens them are the same on all iPhones with your Apple Account and this app. iCloud Keychain carries them, encrypted end to end."
                        : "Gives your servers, settings and this iPhone’s key to your other iPhones with this app. They need the same Apple Account and iCloud Keychain. Any of them can then open your servers.")
                }
            }
            .navigationTitle("Servers")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: ServerProfile.self) { server in
                EditServerView(server: server, isNew: !servers.contains { $0.id == server.id }, ring: sharing.ring, isShared: isShared) { saved in
                    store.save(saved)
                    onDone(true)
                }
            }
            .toolbar {
                if current != nil || changed {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { onDone(changed) } }
                }
            }
        }
        .onAppear(perform: refresh)
        .task {
            // The first servers of a new iPhone may arrive while the person looks at this list.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                if sharing.sync() != Sharing.News() { changed = current != nil }
                refresh()
            }
        }
    }

    private func share() {
        problem = nil
        do { try sharing.turnOn() } catch { problem = error.localizedDescription }
        refresh()
    }

    private func row(_ server: ServerProfile) -> some View {
        HStack {
            Button {
                store.select(server)
                onDone(true)
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: server.id == current ? "checkmark.circle.fill" : "desktopcomputer")
                        .foregroundStyle(server.id == current ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
                        .frame(width: 26)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(server.title).foregroundStyle(.primary)
                        Text(server.address).font(.footnote).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(server.id == current ? .isSelected : [])
            Button("Edit \(server.title)", systemImage: "info.circle") { path.append(server) }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
        }
        .swipeActions {
            Button("Delete", role: .destructive) {
                if server.id == current { changed = true }
                store.remove(server)
                refresh()
            }
        }
    }

    private func refresh() {
        servers = store.servers
        current = store.current?.id
        isShared = sharing.isOn
    }
}

extension ServerProfile: Hashable {
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

private struct EditServerView: View {
    let original: ServerProfile
    let isNew: Bool
    let ring: KeyRing
    let isShared: Bool
    let onSaved: (ServerProfile) -> Void
    @State private var server: ServerProfile
    @State private var port: String
    @State private var importingKey = false
    @State private var pastedKey = ""
    @State private var publicKey = ""
    @State private var copied = false
    @State private var problem: String?
    @State private var untrusted: String?
    @State private var check: Task<Void, Never>?

    init(server: ServerProfile, isNew: Bool, ring: KeyRing, isShared: Bool, onSaved: @escaping (ServerProfile) -> Void) {
        original = server
        self.isNew = isNew
        self.ring = ring
        self.isShared = isShared
        self.onSaved = onSaved
        _server = State(initialValue: server)
        _port = State(initialValue: String(server.port))
    }

    var body: some View {
        Form {
            Section {
                TextField("Name (optional)", text: $server.name)
                TextField("Host or IP", text: $server.host).keyboardType(.URL).textContentType(.URL)
                    .textInputAutocapitalization(.never)
                TextField("Username", text: $server.user).textInputAutocapitalization(.never)
                LabeledContent("Port") {
                    TextField("22", text: $port).keyboardType(.numberPad).multilineTextAlignment(.trailing)
                }
            } footer: {
                Text("For a Mac, turn on Remote Login in System Settings › General › Sharing. The host is the name shown there, such as studio.local.")
            }
            Section {
                Picker("Key", selection: $server.usesImportedKey) {
                    Text(isShared ? "My iPhones’ Key" : "This iPhone’s Key").tag(false)
                    Text("Existing Key").tag(true)
                }
                if server.usesImportedKey {
                    SecureField(original.usesImportedKey ? "Saved. Paste to replace" : "Paste a private key", text: $pastedKey)
                        .textInputAutocapitalization(.never)
                    Button("Import SSH private key", systemImage: "folder") { importingKey = true }
                        .fileImporter(isPresented: $importingKey, allowedContentTypes: [.data]) { result in
                            do {
                                let url = try result.get()
                                let scoped = url.startAccessingSecurityScopedResource()
                                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                                let handle = try FileHandle(forReadingFrom: url)
                                defer { try? handle.close() }
                                guard let data = try handle.read(upToCount: maxPrivateKeyBytes), data.count < maxPrivateKeyBytes,
                                      let key = String(data: data, encoding: .utf8) else { throw IdentityError.invalid }
                                _ = try SSHIdentity.parse(key)
                                pastedKey = key
                                problem = nil
                            } catch { problem = error.localizedDescription }
                        }
                } else {
                    Button(copied ? "Copied" : "Copy Public Key", systemImage: copied ? "checkmark" : "doc.on.doc") {
                        UIPasteboard.general.string = publicKey
                        copied = true
                    }
                    .disabled(publicKey.isEmpty)
                    ShareLink("Share Public Key", item: publicKey).disabled(publicKey.isEmpty)
                }
            } header: {
                Text("SSH Key")
            } footer: {
                Text(server.usesImportedKey
                    ? "Use an Ed25519, ECDSA or RSA (2048+ bits) key without a passphrase. The key stays in this iPhone’s Keychain."
                    : "Add the public key as one line in ~/.ssh/authorized_keys on the server. " + (isShared ? "Your iPhones share the private key through iCloud Keychain." : "The private key never leaves this iPhone."))
            }
            if let problem {
                Section { Label(problem, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
            }
            Section {
                Button(action: { connect(server) }) {
                    HStack {
                        Text(check == nil ? "Connect" : "Connecting…")
                        Spacer()
                        if check != nil { ProgressView() }
                    }
                }
                .disabled(check != nil)
            }
        }
        .autocorrectionDisabled()
        .navigationTitle(isNew ? "Add Server" : original.title)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            do { publicKey = try ring.identities().first?.publicKeyLine(comment: "remote-codex-iphone") ?? "" }
            catch { problem = error.localizedDescription }
        }
        .onDisappear { check?.cancel() }
        .alert(TrustPrompt.title(server), isPresented: Binding(get: { untrusted != nil }, set: { if !$0 { untrusted = nil } }), presenting: untrusted) { fingerprint in
            Button("Trust and Connect") {
                var trusted = server
                trusted.fingerprint = fingerprint
                connect(trusted)
            }
            Button("Cancel", role: .cancel) {}
        } message: { Text(TrustPrompt.message(server, $0)) }
    }

    private func connect(_ draft: ServerProfile) {
        problem = nil
        var next = draft
        next.host = next.host.trimmingCharacters(in: .whitespaces)
        next.user = next.user.trimmingCharacters(in: .whitespaces)
        next.name = next.name.trimmingCharacters(in: .whitespaces)
        next.port = Int(port) ?? 0
        // A confirmed identity belongs to one address.
        if next.fingerprint == original.fingerprint, next.host != original.host || next.port != original.port { next.fingerprint = "" }
        server = next
        let candidate = next
        check = Task {
            defer { check = nil }
            do {
                try candidate.validate()
                var imported: SSHIdentity?
                let identities: [SSHIdentity]
                if candidate.usesImportedKey {
                    if pastedKey.isEmpty, let saved = try IdentityStore.load(candidate.keyAccount) { identities = [saved] }
                    else {
                        let pasted = try SSHIdentity.parse(pastedKey)
                        identities = [pasted]
                        imported = pasted
                    }
                } else { identities = try ring.identities() }
                let transport = try SSHTransport(profile: candidate, identities: identities)
                defer { transport.close() }
                try await transport.authenticate()
                try Task.checkCancellation()
                if let imported { try IdentityStore.save(imported, account: candidate.keyAccount) }
                else if !candidate.usesImportedKey, let key = transport.accepted { ring.accepted(key) }
                onSaved(candidate)
            } catch is CancellationError {
            } catch SSHFailure.untrusted(let fingerprint) {
                untrusted = fingerprint
            } catch { problem = error.localizedDescription }
        }
    }
}
