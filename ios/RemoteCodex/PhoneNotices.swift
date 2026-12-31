import UserNotifications

/// Shows notifications and reports which chat the person opened from one.
@MainActor
final class PhoneNotices: NSObject, AwayNotices {
    private let center = UNUserNotificationCenter.current()
    private(set) var allowed = false
    private var asked = false
    var onOpen: (_ server: UUID, _ chat: String) -> Void = { _, _ in }

    override init() {
        super.init()
        center.delegate = self
        refresh()
    }

    /// The person can change this in Settings at any time.
    func refresh() {
        Task { allowed = Self.allows(await center.notificationSettings()) }
    }

    private static func allows(_ settings: UNNotificationSettings) -> Bool {
        [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
    }

    /// iOS asks the person once. That happens with the first message they send, when it is clear what it is for.
    func ask(_ granted: @escaping () -> Void) {
        guard !allowed, !asked else { return }
        asked = true
        Task {
            allowed = (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
            if allowed { granted() }
        }
    }

    func tell(_ news: AwayNews, server: UUID) {
        let content = content(news.chat, server, news.kind == .failed ? "Stopped with a problem: " + news.text : news.text)
        content.sound = .default
        show(content, news.chat)
    }

    func stillWorking(_ chat: RunningChat, server: UUID) {
        let content = content(chat, server, "\(chat.agent) is still working. The iPhone has paused this app, so the next notification may come late.")
        content.interruptionLevel = .passive
        show(content, chat)
    }

    func clear() {
        center.removeAllDeliveredNotifications()
        refresh()
    }

    private func content(_ chat: RunningChat, _ server: UUID, _ text: String) -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = chat.title
        content.body = text
        content.threadIdentifier = chat.id
        content.userInfo = ["server": server.uuidString, "chat": chat.id]
        return content
    }

    /// Each chat has one notification, and a newer one takes its place.
    private func show(_ content: UNNotificationContent, _ chat: RunningChat) {
        center.add(UNNotificationRequest(identifier: chat.id, content: content, trigger: nil))
    }

    nonisolated static func place(_ response: UNNotificationResponse) -> (server: UUID, chat: String)? {
        let info = response.notification.request.content.userInfo
        guard let server = (info["server"] as? String).flatMap(UUID.init(uuidString:)), let chat = info["chat"] as? String, !chat.isEmpty else { return nil }
        return (server, chat)
    }
}

extension PhoneNotices: UNUserNotificationCenterDelegate {
    // Not `async`: Swift would then report the end on another thread, and iOS stops the app for that.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler done: @escaping () -> Void) {
        let place = Self.place(response)
        DispatchQueue.main.async {
            if let place { self.onOpen(place.server, place.chat) }
            done()
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler show: @escaping (UNNotificationPresentationOptions) -> Void) {
        DispatchQueue.main.async { show([]) }
    }
}
