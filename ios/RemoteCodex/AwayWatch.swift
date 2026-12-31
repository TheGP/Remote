import Foundation

/// Development builds write down when iOS gave and took time. Chats and their words are never part of it.
enum AwayTrace {
    static func note(_ event: String) {
        #if DEBUG
        guard let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.appending(path: "away.log") else { return }
        var text = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
        if text.utf8.count > 60_000 { text = String(text.suffix(30_000)) }
        try? (text + Date.now.ISO8601Format(.iso8601(timeZone: .current, includingFractionalSeconds: true)) + " " + event + "\n").write(to: file, atomically: true, encoding: .utf8)
        #endif
    }
}

/// The time iOS gives the app after the person has left it.
@MainActor
protocol AwayTime: AnyObject {
    /// A short time, which every app gets. `expired` runs when it is used up.
    func hold(_ expired: @escaping () -> Void)
    func letGo()
    /// Time for as long as an answer takes, asked for while the app is still open. Called again when the chats change.
    func work(on chats: [RunningChat], _ expired: @escaping () -> Void)
    func workDone()
    var isWorking: Bool { get }
    /// Asks iOS to start the app now and then for a look.
    func lookLater()
    func noLook()
}

/// What the person sees outside the app.
@MainActor
protocol AwayNotices: AnyObject {
    var allowed: Bool { get }
    /// Asks the person once. `granted` runs if they say yes to it now.
    func ask(_ granted: @escaping () -> Void)
    func tell(_ news: AwayNews, server: UUID)
    func stillWorking(_ chat: RunningChat, server: UUID)
    func clear()
}

/// Listens for the end of an answer after the person has left the app, and notifies them.
///
/// For a while the page's own connection stays open, so coming back needs no loading. When it breaks, this makes a connection of its own.
@MainActor
final class AwayWatch {
    struct Saved: Codable { let server: UUID; let chats: [RunningChat] }

    private let time: any AwayTime
    private let notices: any AwayNotices
    private let defaults: UserDefaults
    private let grace: Duration
    private let interval: Duration
    private let key = "away"

    private var server: UUID?
    /// Holds the key, because the Keychain is closed while the phone is locked.
    private var connect: (() throws -> any LineLink)?
    private var release: () -> Void = {}
    private var current: [RunningChat] = []
    private(set) var log = AwayLog()
    private(set) var isAway = false
    /// Nothing is running any more, so what has arrived is complete.
    var isDone: Bool { isAway && log.chats.isEmpty }
    private var graceTask: Task<Void, Never>?
    private var listening: Task<Void, Never>?
    private var ending: Task<Void, Never>?

    init(time: any AwayTime, notices: any AwayNotices, defaults: UserDefaults = .standard,
         grace: Duration = .seconds(22), interval: Duration = .seconds(15)) {
        self.time = time
        self.notices = notices
        self.defaults = defaults
        self.grace = grace
        self.interval = interval
    }

    // MARK: In the app

    /// The page reports which chats are being worked on whenever that changes.
    func working(_ chats: [RunningChat]) {
        guard !isAway else { return }
        current = chats
        ending?.cancel()
        guard !chats.isEmpty else {
            // A queued message starts the next turn right after this one.
            ending = Task { [weak self] in
                try? await Task.sleep(for: .seconds(3))
                if !Task.isCancelled { self?.time.workDone() }
            }
            return
        }
        guard notices.allowed else {
            notices.ask { [weak self] in
                guard let self else { return }
                working(current)
            }
            return
        }
        time.work(on: chats) { [weak self] in self?.workExpired() }
    }

    // MARK: Away

    /// `release` closes the page's connection, for when the time is over.
    func left(_ server: UUID, connect: (() throws -> any LineLink)?, release: @escaping () -> Void) {
        isAway = true
        self.server = server
        self.connect = connect
        self.release = release
        ending?.cancel()
        log = AwayLog(notices.allowed ? current : [])
        AwayTrace.note("left, \(log.chats.count) running, notifications \(notices.allowed ? "on" : "off")")
        holdOn()
    }

    /// The page has sent what it was sending. `nil` when it could not say.
    func settled(_ chats: [RunningChat]?) {
        guard isAway, notices.allowed, let chats else { return }
        log.update(chats)
        AwayTrace.note("page settled, \(log.chats.count) running")
    }

    /// A line of the page's own connection.
    func received(_ line: String) {
        guard isAway else { return }
        if let news = log.read(line) { tell(news) }
    }

    /// The page's own connection is gone.
    func lost() {
        AwayTrace.note("connection lost, \(log.chats.count) running")
        guard isAway, !log.chats.isEmpty else { return }
        listen()
    }

    func returned() {
        AwayTrace.note("returned")
        isAway = false
        stopListening()
        graceTask?.cancel()
        time.letGo()
        time.noLook()
        defaults.removeObject(forKey: key)
        connect = nil
        release = {}
        notices.clear()
    }

    /// Keeps everything open for a moment, because many people come right back.
    private func holdOn() {
        graceTask?.cancel()
        time.hold { [weak self] in self?.timeUp() }
        graceTask = Task { [weak self, grace] in
            try? await Task.sleep(for: grace)
            guard let self, !Task.isCancelled, isAway else { return }
            if log.chats.isEmpty { close(); time.workDone() }
            // The longer time goes on without the short one, which has to end before iOS ends it.
            else if time.isWorking { time.letGo() }
        }
    }

    private func close() {
        AwayTrace.note("closes the connection")
        stopListening()
        release()
        time.letGo()
    }

    private func tell(_ news: AwayNews) {
        guard let server else { return }
        AwayTrace.note("notifies: \(news.kind)")
        notices.tell(news, server: server)
        guard log.chats.isEmpty else { return }
        // The person probably opens the app now, and finds it as they left it.
        stopListening()
        if isAway { holdOn() }
        time.workDone()
    }

    private func workExpired() {
        guard isAway, !log.chats.isEmpty else { return }
        holdOn()
    }

    private func timeUp() {
        AwayTrace.note("time is up, \(log.chats.count) running")
        guard isAway else { time.letGo(); return }
        graceTask?.cancel()
        if !log.chats.isEmpty, let server {
            defaults.set(try? JSONEncoder().encode(Saved(server: server, chats: log.chats)), forKey: key)
            time.lookLater()
            for chat in log.chats { notices.stillWorking(chat, server: server) }
        }
        time.workDone()
        close()
    }

    // MARK: A connection of its own

    private func listen() {
        guard listening == nil else { return }
        listening = Task { [weak self] in
            var pause = 1.0
            while let self, !Task.isCancelled, !log.chats.isEmpty, let connect {
                do {
                    let link = CompanionLink(try connect())
                    defer { link.close() }
                    link.onNotification = { [weak self] in self?.heard($0) }
                    try await link.open()
                    pause = 1
                    var first = true
                    while !Task.isCancelled, !link.isClosed, !log.chats.isEmpty {
                        try await look(link, subscribe: first)
                        first = false
                        try await Task.sleep(for: interval)
                    }
                } catch let error as SSHFailure where error.isFinal { return }
                catch {}
                try? await Task.sleep(for: .seconds(pause))
                pause = min(pause * 2, 15)
            }
            if !Task.isCancelled { self?.listening = nil }
        }
    }

    private func stopListening() {
        listening?.cancel()
        listening = nil
    }

    private func heard(_ notification: [String: Any]) {
        if let news = log.read(notification) { tell(news) }
    }

    /// Asks for the newest turn of each chat, and to hear about the next events.
    private func look(_ link: CompanionLink, subscribe: Bool) async throws {
        for chat in log.chats {
            if subscribe {
                // Codex sends events only to those who opened the chat. It repeats an open question, as Claude Code does.
                if chat.provider == "codex" {
                    do { _ = try await link.rpc("thread/resume", ["threadId": chat.id, "excludeTurns": true], provider: chat.provider) }
                    catch is CompanionLink.Refused {}
                } else {
                    do { _ = try await link.rpc("thread/read", ["threadId": chat.id, "includeTurns": false], provider: chat.provider) }
                    catch is CompanionLink.Refused {}
                }
            }
            guard var turn = try await latest(link, chat, "notLoaded") else { continue }
            if turn["status"] as? String != "inProgress", let full = try? await latest(link, chat, "full") { turn = full }
            guard !Task.isCancelled else { return }
            if let news = log.check(chat.id, latest: turn) { tell(news) }
        }
    }

    private func latest(_ link: CompanionLink, _ chat: RunningChat, _ view: String) async throws -> [String: Any]? {
        do {
            let page = try await link.rpc("thread/turns/list", ["threadId": chat.id, "limit": 1, "sortDirection": "desc", "itemsView": view], provider: chat.provider)
            return (page["data"] as? [[String: Any]])?.first
        } catch is CompanionLink.Refused { return nil }
    }

    // MARK: A look now and then

    /// iOS started the app for a moment. `connect` finds the server when the app was closed in between.
    func lookNow(connect find: (UUID) -> (() throws -> any LineLink)?) async {
        guard let saved = defaults.data(forKey: key).flatMap({ try? JSONDecoder().decode(Saved.self, from: $0) }) else { return }
        guard let open = connect ?? find(saved.server) else { AwayTrace.note("looks, but has no key"); return }
        AwayTrace.note("looks after \(saved.chats.count)")
        server = saved.server
        log = AwayLog(saved.chats)
        do {
            let link = CompanionLink(try open())
            defer { link.close() }
            link.onNotification = { [weak self] in self?.heard($0) }
            try await link.open()
            try await look(link, subscribe: true)
        } catch {}
        // The person may have opened the app meanwhile.
        guard defaults.data(forKey: key) != nil else { return }
        if log.chats.isEmpty { defaults.removeObject(forKey: key); return }
        defaults.set(try? JSONEncoder().encode(Saved(server: saved.server, chats: log.chats)), forKey: key)
        time.lookLater()
    }
}

private extension SSHFailure {
    /// Trying again would give the same answer.
    var isFinal: Bool {
        switch self {
        case .untrusted, .rejected: true
        default: false
        }
    }
}
