import Foundation

/// A chat the AI is working in.
struct RunningChat: Codable, Equatable {
    let id: String
    var turn: String?
    var title = "Chat"
    var agent = "The AI"
    var provider = ""

    init(id: String, turn: String? = nil, title: String = "Chat", agent: String = "The AI", provider: String = "") {
        self.id = id
        self.turn = turn
        self.title = title
        self.agent = agent
        self.provider = provider
    }

    init?(_ value: Any) {
        guard let value = value as? [String: Any], let id = value["id"] as? String, !id.isEmpty else { return nil }
        self.init(id: id, turn: value["turn"] as? String, title: value["title"] as? String ?? "Chat",
                  agent: value["agent"] as? String ?? "The AI", provider: value["provider"] as? String ?? "")
    }
}

/// What the person should hear about while they are away.
struct AwayNews: Equatable {
    enum Kind: Equatable { case finished, failed, asks }
    let kind: Kind
    let chat: RunningChat
    let text: String
}

/// Reads what the companion reports and works out what is worth a notification. Each chat is told about once.
struct AwayLog {
    private(set) var chats: [RunningChat]
    private var replies: [String: String] = [:]
    private var over: Set<String> = []

    init(_ chats: [RunningChat] = []) { self.chats = chats.filter { $0.id != Self.unsent } }

    /// The page's last word on what is running, given a moment after the person left.
    mutating func update(_ chats: [RunningChat]) {
        self.chats = chats.filter { chat in chat.id != Self.unsent && !over.contains(chat.turn ?? "") }
    }
    /// A chat whose first message has not reached the server yet.
    static let unsent = "new"

    /// One line from the companion, as the chat page would get it.
    mutating func read(_ line: String) -> AwayNews? {
        guard !chats.isEmpty, let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
              let notification = message["notification"] as? [String: Any] else { return nil }
        return read(notification)
    }

    mutating func read(_ notification: [String: Any]) -> AwayNews? {
        guard let method = notification["method"] as? String, let params = notification["params"] as? [String: Any],
              let id = params["threadId"] as? String, let index = chats.firstIndex(where: { $0.id == id }) else { return nil }
        let turn = params["turn"] as? [String: Any]
        switch method {
        case "turn/started":
            chats[index].turn = turn?["id"] as? String ?? chats[index].turn
        case "item/completed":
            if let text = Self.reply(params["item"]) { replies[id] = text }
        case "turn/completed":
            guard let turn else { return nil }
            return ended(turn, index)
        case "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval",
             "item/tool/requestUserInput", "mcpServer/elicitation/request":
            return done(index, .asks, Self.question(method, params))
        default: break
        }
        return nil
    }

    /// The newest turn of a chat, for a connection that may have missed its end.
    mutating func check(_ id: String, latest turn: [String: Any]?) -> AwayNews? {
        guard let turn, let turnId = turn["id"] as? String, let index = chats.firstIndex(where: { $0.id == id }) else { return nil }
        if turn["status"] as? String == "inProgress" {
            chats[index].turn = turnId
            return nil
        }
        // Without a known turn the message may still be on its way, and the newest turn is an older one.
        return chats[index].turn == turnId ? ended(turn, index) : nil
    }

    private mutating func ended(_ turn: [String: Any], _ index: Int) -> AwayNews? {
        let id = turn["id"] as? String
        if let expected = chats[index].turn, let id, id != expected { return nil }
        if let id { over.insert(id) }
        let text = (turn["items"] as? [Any])?.reversed().lazy.compactMap(Self.reply).first ?? replies[chats[index].id]
        switch turn["status"] as? String {
        case "interrupted":
            // Someone stopped it, so there is nothing to tell.
            chats.remove(at: index)
            return nil
        case "failed":
            let error = turn["error"] as? [String: Any]
            return done(index, .failed, error?["message"] as? String ?? turn["error"] as? String ?? "It stopped because of a problem.")
        default:
            return done(index, .finished, text ?? "The answer is ready.")
        }
    }

    private mutating func done(_ index: Int, _ kind: AwayNews.Kind, _ text: String) -> AwayNews {
        AwayNews(kind: kind, chat: chats.remove(at: index), text: PlainText.short(text))
    }

    private static func reply(_ item: Any?) -> String? {
        guard let item = item as? [String: Any], item["type"] as? String == "agentMessage", let text = item["text"] as? String,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return text
    }

    private static func question(_ method: String, _ params: [String: Any]) -> String {
        if let first = (params["questions"] as? [[String: Any]])?.first?["question"] as? String { return first }
        var parts = [params["reason"], params["message"], params["command"], params["grantRoot"]].compactMap { $0 as? String }.filter { !$0.isEmpty }
        // Claude Code names the tool twice, as in “Bash” and “Bash⏎ls”.
        if parts.count > 1, parts[1].hasPrefix(parts[0] + "\n") { parts = [parts[0] + ": " + parts[1].dropFirst(parts[0].count + 1)] + parts.dropFirst(2) }
        if parts.isEmpty { return method == "item/tool/requestUserInput" ? "It has a question for you." : "It needs your OK to go on." }
        return (method.hasSuffix("requestApproval") ? "Needs your OK: " : "") + parts.joined(separator: " · ")
    }
}

/// Answers are written in Markdown, which a notification shows as signs.
enum PlainText {
    static func short(_ text: String, _ length: Int = 180) -> String {
        var text = text.replacing(/```[^\n]*\n?/, with: " ")
        text = text.replacing(/!?\[([^\]\n]*)\]\([^)\s]*\)/) { String($0.output.1) }
        text = text.replacing(/(?m)^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/, with: "")
        text = text.replacing(/\*\*|__|`/, with: "")
        text = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return text.count > length ? text.prefix(length - 1).trimmingCharacters(in: .whitespaces) + "…" : text
    }
}

/// What the companion says while the page is asleep, for when it wakes up.
struct HeldLines {
    private var lines: [String] = []
    private var bytes = 0
    /// Too much came in. Loading the chat again is faster than going through all of it.
    private(set) var isFull = false
    private let limit: Int

    init(limit: Int = 8 << 20) { self.limit = limit }

    mutating func add(_ line: String) {
        guard !isFull else { return }
        bytes += line.utf8.count
        if bytes > limit { lines = []; isFull = true } else { lines.append(line) }
    }

    mutating func take() -> [String] {
        defer { self = HeldLines(limit: limit) }
        return lines
    }
}
