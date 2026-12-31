import AVFoundation
import SwiftUI
import UIKit
import WebKit
import UserNotifications

/// Hosts the shared chat page and connects it to the companion over SSH.
final class ChatViewController: UIViewController {
    private let tools = MobileTools()
    private var workflowActive = false
    private var background: UIBackgroundTaskIdentifier = .invalid
    /// The connection was due to close, but a workflow still needs it.
    private var closesLater = false
    private let store: ServerStore
    private let sharing: Sharing
    private let away: AwayWatch
    private let web: WKWebView
    private let dictation = Dictation()
    private var transport: SSHTransport?
    private var transportError: String?
    private var foreground = false
    private var leftAt = Date.distantPast
    /// The companion answers on `transport`.
    private var isConnected = false
    /// What the companion said while the page was asleep.
    private var held = HeldLines()
    /// The page asked for a connection before iOS counted the app as open.
    private var waitingToConnect: Int?
    /// After the person leaves, the page stays awake until it has sent what it was sending.
    private var isSettling = false
    private var departure = 0
    /// The page still believes in a connection that is gone.
    private var isPageBehind = false
    private var needsPage = false
    private var lineCount = 0
    /// Whether the companion has said anything on this connection. If not, trying again is no use.
    private var hasAnswered = false
    /// The chat the person chose in a notification, for a page that is about to load.
    private var opening: String?
    /// The page remembers the last server's profile, which is of no use for another server.
    private var forgetsServer = false
    private var trustAlert: UIAlertController?
    /// Looks for changes from the person's other iPhones while the app is open.
    private var watch: Task<Void, Never>?
    private lazy var conversations = button("sidebar.left", "Conversations", "conversations")
    private lazy var newChat = button("square.and.pencil", "New conversation", "new-chat")
    private lazy var macScreen = button("display", "Mac screen", "mac-screen")
    private weak var screen: ScreenViewController?
    private let more = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: nil)
    /// Identifies the loaded page, so a late answer never reaches the page that replaced it.
    private var page = ""

    init(store: ServerStore, sharing: Sharing, away: AwayWatch, opening: (server: UUID, chat: String)? = nil) {
        self.store = store
        self.sharing = sharing
        sharing.sync()
        self.away = away
        if let opening, let server = store.servers.first(where: { $0.id == opening.server }) {
            forgetsServer = store.current != server
            if forgetsServer { store.select(server) }
            self.opening = opening.chat
        }
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(WebAssets(), forURLScheme: WebAssets.scheme)
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.allowsInlineMediaPlayback = true
        // The chat goes on behind the Mac's screen.
        configuration.preferences.inactiveSchedulingPolicy = .none
        web = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
        configuration.userContentController.add(WeakMessageHandler(self), name: "remoteCodex")
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private static let bridge = """
    (() => {
      const page = crypto.randomUUID();
      window.remoteCodexMobile = true;
      window.remoteCodexIOS = true;
      window.remoteCodexWide = matchMedia('(min-width: 640px)');
      window.remoteAndroid = {
        onmessage: null,
        postMessage: line => webkit.messageHandlers.remoteCodex.postMessage({ page, line })
      };
      window.remoteCodexScreen = () => webkit.messageHandlers.remoteCodex.postMessage({ page, screen: true });
      window.remoteCodexAssistant = assistant => webkit.messageHandlers.remoteCodex.postMessage({ page, assistant });
      window.remoteCodexControls = controls => webkit.messageHandlers.remoteCodex.postMessage({ page, controls });
      window.remoteCodexRunning = running => webkit.messageHandlers.remoteCodex.postMessage({ page, running });
      // What a person wants to be the same on all their iPhones. Unread marks and drafts belong to one iPhone.
      const shared = ['theme', 'completionSound', 'completionVolume', 'skipTestDiffs', 'conversationNotes', 'finishedThreads', 'archivedThreads', 'startupProjects', 'threadOrders', 'threadOrderCutoffs'];
      const saved = () => { try { return JSON.parse(localStorage.getItem('android-preferences')) || {}; } catch { return {}; } };
      const tell = (settings, isChange) => { if (Object.keys(settings).length) webkit.messageHandlers.remoteCodex.postMessage({ page, settings, isChange }); };
      const read = (all, wanted) => Object.fromEntries(shared.filter(name => all[name] !== undefined && wanted(name)).map(name => [name, JSON.stringify(all[name])]));
      window.remoteCodexSettingsChanged = (before, after) => tell(read(after, name => JSON.stringify(before[name]) !== JSON.stringify(after[name])), true);
      window.remoteCodexTakeSettings = settings => {
        const all = saved();
        for (const [name, value] of Object.entries(settings)) if (shared.includes(name)) all[name] = JSON.parse(value);
        localStorage.setItem('android-preferences', JSON.stringify(all));
      };
      addEventListener('DOMContentLoaded', () => tell(read(saved(), () => true), false));
      Object.defineProperty(window, 'remoteCodexDeliver', {
        value: (target, lines) => { if (target === page) for (const data of lines) window.remoteAndroid.onmessage?.({ data }); }
      });
    })();
    """

    override func loadView() {
        let root = FoldAwareView()
        root.backgroundColor = UIColor { $0.userInterfaceStyle == .dark
            ? UIColor(red: 0.114, green: 0.129, blue: 0.122, alpha: 1) : UIColor(red: 0.98, green: 0.98, blue: 0.973, alpha: 1) }
        root.onFold = { [weak self] in self?.apply($0) }
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false
        web.isOpaque = false
        web.backgroundColor = .clear
        // The page is laid out edge to edge and reads each safe area inset itself through env().
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        #if DEBUG
        web.isInspectable = true
        #endif
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        view.keyboardLayoutGuide.usesBottomSafeArea = false
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: view.topAnchor),
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        ])
        dictation.onChange = { [weak self] status in
            guard let self else { return }
            // Words spoken while the Mac's screen is open belong to the Mac.
            if let screen { screen.speechChanged(status) } else { send(["notification": ["method": "dictation/changed", "params": status]]) }
        }
        more.accessibilityLabel = "More"
        navigationItem.leftBarButtonItem = conversations
        navigationItem.trailingItemGroups = [.fixedGroup(items: [newChat, macScreen, more])]
        #if !IOS_27_0_SDK
        if #available(iOS 27.1, *) {
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (self: Self, _) in self.placeControls() }
        }
        #endif
        // The completion chime respects the silent switch and never stops other audio.
        try? AVAudioSession.sharedInstance().setCategory(.ambient)
        loadPage()
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        placeControls()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if store.current == nil { showServers() }
    }

    private func loadPage() {
        tools.cancelRequests()
        workflowActive = false
        endBackground()
        page = ""
        let scripts = web.configuration.userContentController
        scripts.removeAllUserScripts()
        var source = Self.bridge
        // Only this page starts with the chosen chat, not one that is loaded later.
        if let opening, let name = try? JSONEncoder().encode(opening) { source += "\nwindow.remoteCodexFirstChat = \(String(decoding: name, as: UTF8.self));" }
        // Drafts are kept separately for each server.
        if forgetsServer { source += "\nlocalStorage.removeItem('android-profile');" }
        if sharing.isOn, let settings = try? JSONEncoder().encode(store.settings) { source += "\nwindow.remoteCodexTakeSettings(\(String(decoding: settings, as: UTF8.self)));" }
        opening = nil
        forgetsServer = false
        waitingToConnect = nil
        scripts.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web.load(URLRequest(url: WebAssets.page))
    }

    /// Opens the chat of a notification.
    func open(_ chat: String, on server: UUID) {
        guard let profile = store.servers.first(where: { $0.id == server }) else { return }
        if let presented = presentedViewController, presented !== trustAlert { dismiss(animated: false) }
        if store.current == profile {
            web.callAsyncJavaScript("window.remoteCodexOpen?.(chat)", arguments: ["chat": chat], in: nil, in: .page)
        } else {
            store.select(profile)
            opening = chat
            switchServer()
        }
    }

    // MARK: Lifecycle

    func resume() {
        let wasAway = !foreground
        foreground = true
        endBackground()
        catchUp()
        lookForChanges()
        if let id = waitingToConnect {
            waitingToConnect = nil
            connect(id)
        }
        if wasAway { back() } else { web.evaluateJavaScript("window.resumeRemoteAndroid?.()") }
        dictation.resume()
        screen?.resume()
    }

    /// The page's connection stays open for a while, so coming right back needs no loading. `AwayWatch` decides for how long.
    func pause() {
        guard foreground else { return }
        foreground = false
        leftAt = .now
        watch?.cancel()
        departure += 1
        screen?.pause()
        dictation.pause()
        if let profile = store.current {
            keepWorkflow()
            away.left(profile.id, connect: try? Self.opener(to: profile), release: { [weak self] in self?.letGo() })
        }
        guard isConnected, store.current != nil else {
            web.evaluateJavaScript("window.pauseRemoteAndroid?.()")
            closeTransport()
            away.lost()
            return
        }
        isSettling = true
        let departure = departure
        Task { [weak self] in
            // iOS may put the page to sleep before it can answer.
            try? await Task.sleep(for: .seconds(12))
            if let self, self.departure == departure { isSettling = false }
        }
        web.callAsyncJavaScript("return await window.remoteCodexSettled?.() ?? null", arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self, self.departure == departure else { return }
            isSettling = false
            guard !foreground else { return }
            away.settled(((try? result.get()) as? [Any])?.compactMap(RunningChat.init))
        }
    }

    /// iOS closed the window, but the answer may still be on its way.
    func leave() {
        pause()
        endBackground()
        letGo()
        away.lost()
    }

    /// A workflow sends its next step from this page, so the connection stays open for as long as iOS allows.
    private func keepWorkflow() {
        guard workflowActive, background == .invalid else { return }
        background = UIApplication.shared.beginBackgroundTask(withName: "Remote workflow") { [weak self] in self?.workflowEnded() }
    }

    private func workflowEnded() {
        let closes = closesLater
        endBackground()
        if closes, !foreground { letGo() }
    }

    private func endBackground() {
        closesLater = false
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    /// What arrived until now is kept, so the finished answer is there at once when the person returns.
    private func letGo() {
        guard transport != nil else { return }
        guard background == .invalid else { closesLater = true; return }
        let arrived = held
        closeTransport()
        held = arrived
        isPageBehind = true
    }

    private func back() {
        isSettling = false
        away.returned()
        // Someone who only copied something elsewhere finds the chat as they left it.
        let showsNewest = !needsPage && (isPageBehind || held.isFull || !isConnected || Date.now.timeIntervalSince(leftAt) > 20)
        if needsPage {
            closeTransport()
            loadPage()
        } else if isPageBehind || held.isFull {
            deliver(held.take())
            reconnect()
        } else if isConnected {
            deliver(held.take())
            confirmConnection()
        } else {
            web.evaluateJavaScript("window.resumeRemoteAndroid?.()")
        }
        needsPage = false
        guard showsNewest else { return }
        web.callAsyncJavaScript("return await window.remoteCodexReturned?.() ?? null", arguments: [:], in: nil, in: .page) { result in
            guard let place = try? result.get() as? [String: Any], let gap = place["gap"] as? Int else { return }
            AwayTrace.note("the chat stands \(gap) points from its end" + (place["touched"] as? Bool == true ? ", touched" : ""))
        }
    }

    private func reconnect() {
        closeTransport()
        isPageBehind = false
        web.evaluateJavaScript("window.pauseRemoteAndroid?.(); window.resumeRemoteAndroid?.()")
    }

    /// A phone that changed its network finds out about a dead connection only much later, so this asks for a sign of life.
    private func confirmConnection() {
        guard let transport else { return }
        let count = lineCount
        // Any answer will do, and the page does not know this number.
        try? transport.send(#"{"id":\#(Int64.max >> 10),"method":"ping"}"#) { _ in }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard let self, foreground, self.transport === transport, lineCount == count else { return }
            reconnect()
        }
    }

    private func closeTransport() {
        let previous = transport
        transport = nil
        isConnected = false
        _ = held.take()
        previous?.close()
    }

    // MARK: Page messages

    fileprivate func receive(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == WebAssets.scheme,
              let body = message.body as? [String: Any], let page = body["page"] as? String else { return }
        if body["screen"] as? Bool == true {
            showScreen()
            return
        }
        if let assistant = body["assistant"] as? [String: Any] {
            screen?.assistantChanged(Assistant(assistant))
            return
        }
        if let controls = body["controls"] as? [String: Any] {
            show(controls)
            return
        }
        if let settings = body["settings"] as? [String: String] {
            // iCloud Keychain is made for small things.
            store.keep(settings: settings.filter { $0.value.utf8.count <= 64 * 1024 }, isChange: body["isChange"] as? Bool == true)
            return
        }
        if let running = body["running"] as? [Any] {
            away.working(running.compactMap(RunningChat.init))
            return
        }
        guard let line = body["line"] as? String, line.utf8.count <= 2 * maxRequestBytes,
              let request = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
              let id = request["id"] as? Int, id > 0 else { return }
        self.page = page
        let params = request["params"] as? [String: Any] ?? [:]
        let method = request["method"] as? String ?? ""
        switch method {
        case "app/settings":
            answer(id, ["configured": store.current != nil, "router": tools.configured])
        case "app/workflow":
            workflowActive = params["active"] as? Bool == true
            answer(id, NSNull())
            if !foreground && !workflowActive { workflowEnded() }
        case "app/workflowFinished":
            if !foreground {
                let content = UNMutableNotificationContent()
                content.title = params["completed"] as? Bool == true ? "Workflow complete" : "Workflow stopped"
                content.body = "Open Remote to check the conversation."
                UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
            }
            answer(id, NSNull())
        case "app/pair":
            showServers()
            answer(id, NSNull())
        case "app/copy":
            UIPasteboard.general.string = params["text"] as? String ?? ""
            answer(id, NSNull())
        case "app/openLink":
            guard let link = (params["href"] as? String).flatMap(URL.init(string:)),
                  ["http", "https"].contains(link.scheme?.lowercased()), link.host()?.isEmpty == false else {
                fail(id, "Open this workspace file on the connected desktop.")
                return
            }
            UIApplication.shared.open(link) { [weak self] opened in
                if opened { self?.answer(id, NSNull()) } else { self?.fail(id, "Could not open the link.") }
            }
        case "app/logo":
            chooseLogo(params["name"] as? String, for: id)
        case "app/dictation":
            dictation.act(params["action"] as? String ?? "")
            answer(id, dictation.status)
        case "app/connect":
            connect(id)
        case let action where action.hasPrefix("app/"):
            tools.handle(action, id: id, params: params, host: self) { [weak self] value, error in
                guard let self, self.page == page else { return }
                if let error { self.fail(id, error) } else { self.answer(id, value ?? NSNull()) }
            }
        default:
            guard let transport else { fail(id, transportError ?? "Connect to a Mac or server first."); return }
            do {
                try transport.send(line) { [weak self] error in
                    guard error != nil else { return }
                    Task { @MainActor in
                        guard let self, self.page == page else { return }
                        self.fail(id, "SSH write interrupted.", deliveryUnknown: true)
                    }
                }
            } catch { fail(id, error.localizedDescription) }
        }
    }

    private func connect(_ id: Int) {
        guard let profile = store.current else { answer(id, false); return }
        guard foreground else { waitingToConnect = id; return }
        let page = page
        Task { [self] in
            closeTransport()
            transportError = nil
            hasAnswered = false
            var session: SSHTransport?
            do {
                guard foreground else { throw SSHFailure.unreachable("Open the app to connect.") }
                let next = try Self.connection(to: profile)
                session = next
                transport = next
                // Lines arrive on the connection's event loop. The main queue keeps their order.
                try await next.open(onLine: { [weak self, weak next] line in
                    DispatchQueue.main.async {
                        guard let self, let next, self.transport === next else { return }
                        self.received(line)
                    }
                }, onClosed: { [weak self, weak next] message in
                    DispatchQueue.main.async {
                        guard let self, let next, self.transport === next else { return }
                        self.disconnected(message)
                    }
                })
                guard self.page == page, transport === next else { next.close(); return }
                isConnected = true
                if !profile.usesImportedKey, let key = next.accepted { sharing.ring.accepted(key) }
                AwayTrace.note("connected")
                answer(id, true)
            } catch {
                session?.close()
                if transport === session { transport = nil }
                guard self.page == page else { return }
                var retry = false
                if session != nil, case .unreachable = error as? SSHFailure { retry = true }
                AwayTrace.note("no connection: " + error.localizedDescription.replacingOccurrences(of: profile.host, with: "the server"))
                fail(id, error.localizedDescription, retry: retry)
                if case .untrusted(let fingerprint) = error as? SSHFailure { confirmHost(profile, fingerprint) }
            }
        }
    }

    private static func connection(to profile: ServerProfile) throws -> SSHTransport { try opener(to: profile)() }

    /// Reads the key now, so that a connection can still be made while the phone is locked and its Keychain is closed.
    static func opener(to profile: ServerProfile) throws -> () throws -> SSHTransport {
        let identities = profile.usesImportedKey ? [try IdentityStore.load(profile.keyAccount)].compactMap(\.self) : try KeyRing().identities()
        guard !identities.isEmpty else {
            throw SSHFailure.unreachable("The saved key for \(profile.title) is missing. Edit the server and paste it again.")
        }
        return { try SSHTransport(profile: profile, identities: identities) }
    }

    private func received(_ line: String) {
        lineCount += 1
        hasAnswered = true
        if !foreground { away.received(line) }
        if foreground || isSettling { deliver([line]); return }
        held.add(line)
        // The page saves the finished answer now, so it is there even if iOS closes the app before the person returns.
        if away.isDone, !held.isFull { deliver(held.take()) }
    }

    private func disconnected(_ message: String) {
        transportError = message
        guard foreground else {
            // The page learns of it when it wakes up, and then connects again at once.
            letGo()
            away.lost()
            return
        }
        closeTransport()
        AwayTrace.note("connection closed while open")
        send(["notification": ["method": "connection/closed", "params": ["message": message, "retry": hasAnswered] as [String: Any]]])
    }

    /// iOS keeps the choice itself, and tells the person about each change.
    private func chooseLogo(_ name: String?, for id: Int) {
        let app = UIApplication.shared
        let shown = app.alternateIconName == nil ? "classic" : "clover"
        guard let name, name != shown else { answer(id, shown); return }
        let page = page
        app.setAlternateIconName(name == "clover" ? "Clover" : nil) { [weak self] error in
            Task { @MainActor in
                guard let self, self.page == page else { return }
                if error == nil { self.answer(id, name) } else { self.fail(id, "iOS could not change the logo.") }
            }
        }
    }

    private func answer(_ id: Int, _ result: Any) { send(["id": id, "result": result]) }

    /// `retry` asks the page to connect again by itself after a while.
    private func fail(_ id: Int, _ message: String, deliveryUnknown: Bool = false, retry: Bool = false) {
        var value: [String: Any] = ["id": id, "error": message]
        if retry { value["retry"] = true }
        if deliveryUnknown { value["deliveryUnknown"] = true }
        send(value)
    }

    private func send(_ value: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
        deliver([String(decoding: data, as: UTF8.self)])
    }

    private func deliver(_ lines: [String]) {
        guard !lines.isEmpty else { return }
        web.callAsyncJavaScript("window.remoteCodexDeliver?.(page, lines)", arguments: ["page": page, "lines": lines], in: nil, in: .page)
    }

    // MARK: Servers

    private func confirmHost(_ profile: ServerProfile, _ fingerprint: String) {
        guard foreground, presentedViewController == nil, trustAlert == nil else { return }
        let alert = UIAlertController(title: TrustPrompt.title(profile), message: TrustPrompt.message(profile, fingerprint), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in self?.trustAlert = nil })
        alert.addAction(UIAlertAction(title: "Trust and Connect", style: .default) { [weak self] _ in
            guard let self else { return }
            trustAlert = nil
            guard store.current == profile else { return }
            var trusted = profile
            trusted.fingerprint = fingerprint
            store.save(trusted)
            loadPage()
        })
        trustAlert = alert
        present(alert, animated: true)
    }

    private func showServers() {
        guard presentedViewController == nil else { return }
        let view = ServersView(store: store, sharing: sharing) { [weak self] changed in
            guard let self else { return }
            dismiss(animated: true)
            if changed { switchServer() }
        }
        let host = UIHostingController(rootView: view)
        host.isModalInPresentation = store.current == nil
        present(host, animated: true)
    }

    /// Takes over what the person changed on another iPhone.
    private func catchUp() {
        let before = store.current, news = sharing.sync()
        guard news != Sharing.News() else { return }
        AwayTrace.note("sharing: got" + (news.key ? " key" : "") + (news.servers ? " servers" : "") + (news.settings ? " settings" : ""))
        if news.settings { web.callAsyncJavaScript("window.remoteCodexTakeSettings?.(settings)", arguments: ["settings": store.settings], in: nil, in: .page) }
        if before != nil, store.current == nil {
            switchServer()
            showServers()
        } else if !isConnected, before != nil, news.key || store.current != before {
            // This time the key fits.
            reconnect()
        }
    }

    private func lookForChanges() {
        watch?.cancel()
        watch = Task { [weak self] in
            var count = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled, let self else { return }
                count += 1
                // Somebody who cannot connect is probably waiting for the key.
                if !isConnected || count % 12 == 0 { catchUp() }
            }
        }
    }

    private func switchServer() {
        closeTransport()
        away.working([])
        forgetsServer = true
        loadPage()
    }

    // MARK: Mac screen

    /// Shows the Mac's screen over a connection of its own, so the video never holds up the chat.
    private func showScreen() {
        guard let profile = store.current else { showServers(); return }
        guard foreground, presentedViewController == nil else { return }
        let screen = ScreenViewController(name: profile.title, speech: { [dictation] action in
            if action == "start" || action == "prepare" { OrderReader.prepare() }
            // Orders are short, and their first step can begin as soon as it is written down.
            dictation.act(action, pace: .milliseconds(400))
            return dictation.status
        }, assist: { [weak self] order in
            self?.web.callAsyncJavaScript("window.remoteCodexOrder?.(order)", arguments: ["order": order.value], in: nil, in: .page)
        }, read: OrderReader.read, connect: { try Self.connection(to: profile) })
        self.screen = screen
        present(ScreenNavigationController(rootViewController: screen), animated: true)
    }

    // MARK: Controls

    private func button(_ symbol: String, _ title: String, _ control: String) -> UIBarButtonItem {
        let action = UIAction(image: UIImage(systemName: symbol)) { [weak self] _ in self?.press(control) }
        let button = UIBarButtonItem(primaryAction: action)
        button.accessibilityLabel = title
        return button
    }

    private func press(_ control: String) {
        web.callAsyncJavaScript("window.remoteCodexControl?.(control)", arguments: ["control": control], in: nil, in: .page)
    }

    /// The page describes its buttons, so both places always offer the same ones.
    private func show(_ controls: [String: Any]) {
        conversations.isHidden = controls["conversations"] as? Bool == false
        newChat.isEnabled = controls["start"] as? Bool == true
        more.menu = UIMenu(children: (controls["menu"] as? [[String: Any]] ?? []).compactMap { [weak self] item in
            guard let id = item["id"] as? String, let title = item["title"] as? String else { return nil }
            return UIAction(title: title, attributes: item["enabled"] as? Bool == true ? [] : .disabled) { _ in self?.press(id) }
        })
    }

    /// A closed iPhone Duo has a strip beside the chat for buttons. Everywhere else they are in the page's header.
    private func placeControls() {
        #if !IOS_27_0_SDK
        guard #available(iOS 27.1, *) else { return }
        let beside = traitCollection.verticalBarEdge != .unspecified
        navigationController?.setNavigationBarHidden(!beside, animated: false)
        web.evaluateJavaScript("document.documentElement.toggleAttribute('data-rail', \(beside))")
        #endif
    }

    // MARK: Fold

    private func apply(_ fold: Fold?) {
        let script = """
        (() => {
          const style = document.documentElement.style, fold = \(fold?.json ?? "null");
          if (fold) document.documentElement.dataset.fold = fold.axis; else delete document.documentElement.dataset.fold;
          style.setProperty('--fold-start', (fold?.start ?? 0) + 'px');
          style.setProperty('--fold-end', (fold?.end ?? 0) + 'px');
        })()
        """
        web.evaluateJavaScript(script)
    }
}

extension ChatViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.request.url == WebAssets.page ? .allow : .cancel
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        apply((view as? FoldAwareView)?.fold)
        placeControls()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // In the background the connection still brings news. The page loads when the person comes back.
        guard foreground else { needsPage = true; return }
        closeTransport()
        loadPage()
    }
}

extension ChatViewController: WKUIDelegate {
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await ask(message, cancel: nil)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await ask(message, cancel: "Cancel")
    }

    private func ask(_ message: String, cancel: String?) async -> Bool {
        guard presentedViewController == nil else { return false }
        return await withCheckedContinuation { answer in
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            if let cancel { alert.addAction(UIAlertAction(title: cancel, style: .cancel) { _ in answer.resume(returning: false) }) }
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in answer.resume(returning: true) })
            present(alert, animated: true)
        }
    }
}

/// `WKUserContentController` keeps its handlers alive, which would otherwise keep the view controller alive too.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: ChatViewController?
    init(_ target: ChatViewController) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) { target?.receive(message) }
}
