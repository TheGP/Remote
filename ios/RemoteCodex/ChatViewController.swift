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
    private let store: ServerStore
    private let web: WKWebView
    private var transport: SSHTransport?
    private var transportError: String?
    private var foreground = false
    private var trustAlert: UIAlertController?
    /// Identifies the loaded page, so a late answer never reaches the page that replaced it.
    private var page = ""

    init(store: ServerStore) {
        self.store = store
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(WebAssets(), forURLScheme: WebAssets.scheme)
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.allowsInlineMediaPlayback = true
        configuration.userContentController.addUserScript(
            WKUserScript(source: Self.bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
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
      Object.defineProperty(window, 'remoteCodexDeliver', {
        value: (target, data) => { if (target === page) window.remoteAndroid.onmessage?.({ data }); }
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
        // The completion chime respects the silent switch and never stops other audio.
        try? AVAudioSession.sharedInstance().setCategory(.ambient)
        loadPage()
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
        web.load(URLRequest(url: WebAssets.page))
    }

    // MARK: Lifecycle

    func resume() {
        foreground = true
        endBackground()
        web.evaluateJavaScript("window.resumeRemoteAndroid?.()")
    }

    func pause(disconnecting: Bool = false) {
        foreground = false
        if workflowActive && !disconnecting {
            if background == .invalid {
                background = UIApplication.shared.beginBackgroundTask(withName: "Remote workflow") { [weak self] in
                    self?.suspend()
                }
            }
            if background != .invalid { return }
        }
        suspend()
    }

    private func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    private func suspend() {
        endBackground()
        guard !foreground else { return }
        web.evaluateJavaScript("window.pauseRemoteAndroid?.()")
        closeTransport()
    }

    private func closeTransport() {
        let previous = transport
        transport = nil
        previous?.close()
    }

    // MARK: Page messages

    fileprivate func receive(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == WebAssets.scheme,
              let body = message.body as? [String: Any], let page = body["page"] as? String, let line = body["line"] as? String,
              line.utf8.count <= 2 * maxRequestBytes,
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
            if !foreground && !workflowActive { suspend() }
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
        let page = page
        Task { [self] in
            closeTransport()
            transportError = nil
            var session: SSHTransport?
            do {
                guard foreground else { throw SSHFailure.unreachable("Open the app to connect.") }
                guard let identity = profile.usesImportedKey ? try IdentityStore.load(profile.keyAccount) : try IdentityStore.phoneIdentity() else {
                    throw SSHFailure.unreachable("The saved key for \(profile.title) is missing. Edit the server and paste it again.")
                }
                let next = try SSHTransport(profile: profile, key: identity.privateKey())
                session = next
                transport = next
                // Lines arrive on the connection's event loop. The main queue keeps their order.
                try await next.open(onLine: { [weak self, weak next] line in
                    DispatchQueue.main.async {
                        guard let self, let next, self.transport === next else { return }
                        self.deliver(line)
                    }
                }, onClosed: { [weak self, weak next] message in
                    DispatchQueue.main.async {
                        guard let self, let next, self.transport === next else { return }
                        self.disconnected(message)
                    }
                })
                guard self.page == page else { next.close(); return }
                answer(id, true)
            } catch {
                session?.close()
                if transport === session { transport = nil }
                guard self.page == page else { return }
                fail(id, error.localizedDescription)
                if case .untrusted(let fingerprint) = error as? SSHFailure { confirmHost(profile, fingerprint) }
            }
        }
    }

    private func disconnected(_ message: String) {
        transportError = message
        closeTransport()
        send(["notification": ["method": "connection/closed", "params": ["message": message]]])
    }

    private func answer(_ id: Int, _ result: Any) { send(["id": id, "result": result]) }

    private func fail(_ id: Int, _ message: String, deliveryUnknown: Bool = false) {
        var value: [String: Any] = ["id": id, "error": message]
        if deliveryUnknown { value["deliveryUnknown"] = true }
        send(value)
    }

    private func send(_ value: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
        deliver(String(decoding: data, as: UTF8.self))
    }

    private func deliver(_ line: String) {
        web.callAsyncJavaScript("window.remoteCodexDeliver?.(page, line)", arguments: ["page": page, "line": line], in: nil, in: .page)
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
        let view = ServersView(store: store) { [weak self] changed in
            guard let self else { return }
            dismiss(animated: true)
            guard changed else { return }
            closeTransport()
            // The page remembers the last server's profile. Drafts are kept separately for each server.
            web.evaluateJavaScript("localStorage.removeItem('android-profile')") { [weak self] _, _ in self?.loadPage() }
        }
        let host = UIHostingController(rootView: view)
        host.isModalInPresentation = store.current == nil
        present(host, animated: true)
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

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { apply((view as? FoldAwareView)?.fold) }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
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
