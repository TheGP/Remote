import Foundation

/// What a spoken order means. Short and clear ones run at once, everything else is for the AI.
enum SpokenOrder: Equatable {
    /// Points on the Mac. Positive is towards the end of a page.
    case scroll(x: Double, y: Double)
    case key(code: Int, flags: MacKey.Flags, times: Int)
    case type(String)
    /// Without a name it clicks where the pointer is.
    case click(name: String?, right: Bool, clicks: Int)
    case open(String)
    case go(URL)
    /// `isWeb` is true if the person said that they mean the web, and not the page or app in front.
    case search(String, isWeb: Bool)
    case stop
    case goOn
    /// Only a sound such as “um”.
    case unclear
    case ask(String)

    init(_ heard: String) {
        let text = heard.trimmingCharacters(in: .whitespacesAndNewlines)
        let words = Self.words(text)
        guard words.contains(where: { !Self.sounds.contains($0) }) else { self = .unclear; return }
        self = Self.typed(text) ?? Self.onTheWeb(text) ?? Self.known(words) ?? .ask(text)
    }

    /// Opening and scrolling change nothing, so these can start while the person still speaks. A wrong word then does no harm.
    var isHarmless: Bool {
        switch self {
        case .scroll, .open, .go, .search: true
        default: false
        }
    }

    /// An address needs its dots, so this reads the words as they were said.
    private static func onTheWeb(_ said: String) -> SpokenOrder? {
        let text = said.replacing(#/^(?:(?:please|okay|ok|now|and|then|so|just|um|uh)[,.]?\s+)+/#.ignoresCase(), with: "").replacing(#/(?:[,\s]+(?:please|now|thanks))?[.!?…\s]*$/#.ignoresCase(), with: "")
        if let match = text.wholeMatch(of: #/(?:go\s?to|go\s+on|go\s+over\s+to|navigate\s+to|take\s+me\s+to|visit|(open(?:\s+up)?))\s+(.+)/#.ignoresCase()), let page = SpokenSite.address(String(match.2)),
           // “Open YouTube” can also mean an app, so the Mac looks for that first.
           match.1 == nil || match.2.contains(#/\.|\bdot\b/#.ignoresCase()) { return .go(page) }
        guard !isForTheAI(text) else { return nil }
        if let match = text.wholeMatch(of: #/(?:google|search\s+(?:on\s+)?google\s+for|search\s+(?:on\s+)?the\s+(?:web|internet)\s+for|google\s+for)\s+(.+)/#.ignoresCase()) { return .search(String(match.1), isWeb: true) }
        if let match = text.wholeMatch(of: #/search\s+for\s+(.+?)\s+(?:on|in)\s+(?:google|the\s+(?:web|internet))/#.ignoresCase()) { return .search(String(match.1), isWeb: true) }
        if let match = text.wholeMatch(of: #/(?:search|search\s+for|look\s+for|look\s+up)\s+(.+)/#.ignoresCase()), !["it", "that", "this", "them"].contains(match.1.lowercased()) {
            return .search(String(match.1.replacing(#/^for\s+/#.ignoresCase(), with: "")), isWeb: false)
        }
        return nil
    }

    /// “When are you opening Safari?” asks the AI something. Nobody wants to search the web for that.
    static func isForTheAI(_ text: String) -> Bool {
        text.contains(#/\b(?:(?:when|why|what|how|where|who|which)\W+(?:\w+\W+){0,2})?(?:are|were|did|do|have|can|could|will|would)(?:n['’]t)?\s+you\b/#.ignoresCase())
    }

    /// “Cancel”, said while macOS asks for a password. Those words never leave the phone, so this has to understand them alone.
    static func isCancel(_ said: String) -> Bool {
        let text = words(said).joined(separator: " ")
        if ["no", "nope", "no thanks", "no thank you", "not now", "never mind", "nevermind", "forget it", "escape", "press escape", "close", "close it", "close this", "close that"].contains(text) { return true }
        guard !text.contains(#/\b(?:don't|do not|not|never)\s+(?:cancel|dismiss|abort|close)/#) else { return false }
        return text.contains(#/\b(?:cancel(?:l?ed|l?ing)?|dismiss|abort)\b|\bclose\b.*\b(?:pop\s?up|window|dialog|dialogue|prompt|box|message|password)\b|\bget rid of\b/#)
    }

    /// Without signs, capitals and polite words around the order.
    private static func words(_ text: String) -> [String] {
        var words = text.lowercased().replacingOccurrences(of: "’", with: "'")
            .split { !$0.isLetter && !$0.isNumber && $0 != "'" }.map(String.init)
        while words.count > 1, let first = words.first, ["please", "okay", "ok", "now", "and", "um", "uh"].contains(first) { words.removeFirst() }
        while words.count > 1, let last = words.last, ["please", "now", "thanks"].contains(last) { words.removeLast() }
        return words
    }

    /// The words to type keep their capitals and signs. Speech ends every sentence with a dot, also a single word.
    private static func typed(_ text: String) -> SpokenOrder? {
        guard let match = text.wholeMatch(of: #/(?:please )?type[:,]?\s+(.+)/#.ignoresCase().dotMatchesNewlines()) else { return nil }
        var words = String(match.1)
        if words.hasSuffix("."), !words.dropLast().contains(where: { ".!?".contains($0) }) { words.removeLast() }
        return .type(words)
    }

    private static let sounds: Set<String> = ["um", "uh", "uhm", "hm", "hmm", "mm", "mhm", "ah", "oh", "eh", "er", "ähm", "äh"]

    private static func known(_ words: [String]) -> SpokenOrder? {
        let order = words.joined(separator: " ")
        if ["stop", "stop it", "stop that", "pause", "wait", "hold on"].contains(order) { return .stop }
        if ["continue", "go on", "carry on", "keep going"].contains(order) { return .goOn }
        if let (code, flags) = shortcuts[order] { return .key(code: code, flags: flags, times: 1) }
        return asScroll(order) ?? asKey(words) ?? asClick(order) ?? asApp(order)
    }

    private static let shortcuts: [String: (Int, MacKey.Flags)] = [
        "copy": (8, .command), "copy that": (8, .command), "copy this": (8, .command), "paste": (9, .command), "paste it": (9, .command), "cut": (7, .command),
        "undo": (6, .command), "undo that": (6, .command), "redo": (6, [.command, .shift]), "select all": (0, .command), "save": (1, .command),
        "new tab": (17, .command), "close tab": (13, .command), "close the tab": (13, .command), "close window": (13, .command), "close the window": (13, .command),
        "next app": (48, .command), "spotlight": (49, .command), "mission control": (126, [.control, .function]),
        "page down": (121, .function), "page up": (116, .function), "zoom in": (24, .command), "zoom out": (27, .command)
    ]

    private static func asScroll(_ order: String) -> SpokenOrder? {
        guard let match = order.wholeMatch(of: #/scroll(?: all the way)?(?: to the)? (up|down|left|right|top|bottom|end)(?: (a little|a bit|a little bit|more|further|again|a lot|all the way|to the top|to the bottom|to the end))?/#) else { return nil }
        let isWhole = order.contains("all the way") || order.contains("to the") || ["top", "bottom", "end"].contains(match.1)
        let size: Double = isWhole ? 40_000 : match.2 == "a lot" ? 1600 : match.2?.hasPrefix("a ") == true ? 200 : 600
        return switch match.1 {
        case "up", "top": .scroll(x: 0, y: -size)
        case "left": .scroll(x: -size, y: 0)
        case "right": .scroll(x: size, y: 0)
        default: .scroll(x: 0, y: size)
        }
    }

    private static let keys: [String: Int] = [
        "return": 36, "enter": 36, "escape": 53, "esc": 53, "tab": 48, "space": 49, "space bar": 49, "spacebar": 49, "delete": 51, "backspace": 51,
        "up": 126, "down": 125, "left": 123, "right": 124, "arrow up": 126, "arrow down": 125, "arrow left": 123, "arrow right": 124,
        "up arrow": 126, "down arrow": 125, "left arrow": 123, "right arrow": 124, "page up": 116, "page down": 121, "home": 115, "end": 119
    ]
    private static let modifiers: [String: MacKey.Flags] = ["command": .command, "cmd": .command, "control": .control, "ctrl": .control, "option": .option, "alt": .option, "shift": .shift]
    private static let counts = ["once": 1, "twice": 2, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10]

    private static func asKey(_ words: [String]) -> SpokenOrder? {
        guard let first = words.first, ["press", "hit"].contains(first) else { return nil }
        var rest = Array(words.dropFirst()), times = 1, flags: MacKey.Flags = []
        if rest.last == "times", rest.count > 2, let count = counts[rest[rest.count - 2]] ?? Int(rest[rest.count - 2]), 1 ... 20 ~= count {
            times = count
            rest.removeLast(2)
        } else if let last = rest.last, ["once", "twice"].contains(last) { times = counts[last] ?? 1; rest.removeLast() }
        if rest.first == "the" { rest.removeFirst() }
        if rest.count > 1, rest.last == "key" { rest.removeLast() }
        while let flag = rest.first.flatMap({ modifiers[$0] }) {
            flags.insert(flag)
            rest.removeFirst()
            if rest.first == "and" { rest.removeFirst() }
        }
        let name = rest.joined(separator: " ")
        // A single letter only means a key together with a modifier. "Press A" could be a button.
        guard let code = keys[name] ?? (flags.isEmpty || name.count != 1 ? nil : KeyboardPage.code(name)) else { return nil }
        if [115, 116, 117, 119, 121, 123, 124, 125, 126].contains(code) { flags.insert(.function) }
        return .key(code: code, flags: flags, times: times)
    }

    private static func asClick(_ order: String) -> SpokenOrder? {
        guard let match = order.wholeMatch(of: #/(double click|right click|click|tap|press|hit)(?: on)?(?: (.+))?/#) else { return nil }
        let right = match.1 == "right click", clicks = match.1 == "double click" ? 2 : 1
        guard let name = match.2.map(String.init), !["here", "there", "it", "that", "this"].contains(name) else {
            return ["press", "hit"].contains(match.1) ? nil : .click(name: nil, right: right, clicks: clicks)
        }
        return isOneName(name) ? .click(name: name, right: right, clicks: clicks) : nil
    }

    private static func asApp(_ order: String) -> SpokenOrder? {
        guard let match = order.wholeMatch(of: #/(?:open|launch|start|switch to)(?: up)? (.+)/#), isOneName(String(match.1)) else { return nil }
        return .open(String(match.1))
    }

    /// "Send and close the window" is more than one step, and "the first mail" needs someone who looks.
    private static func isOneName(_ name: String) -> Bool {
        let words = name.split(separator: " ")
        return name.count > 1 && words.count <= 5 && !words.contains { ["and", "then", "first", "second", "third", "last", "next", "that", "which", "from", "with", "in", "my"].contains($0) }
    }
}

/// What the AI does on the Mac, as the chat page tells it.
struct Assistant: Equatable {
    struct Question: Equatable {
        var id: String, text: String
        /// Some questions need the chat, for example long ones that do not fit here.
        var isShort: Bool
    }

    var name = "AI", text = "", problem = ""
    var isWorking = false
    /// True when it works on the Mac's screen, and not only in the chat.
    var isOnScreen = false
    var question: Question?

    init() {}

    init(_ value: [String: Any]) {
        (name, text, problem) = (value["name"] as? String ?? "AI", value["text"] as? String ?? "", value["problem"] as? String ?? "")
        (isWorking, isOnScreen) = (value["working"] as? Bool == true, value["onScreen"] as? Bool == true)
        guard let asked = value["question"] as? [String: Any], let id = asked["id"] as? String, let words = asked["text"] as? String else { return }
        question = Question(id: id, text: words, isShort: asked["short"] as? Bool == true)
    }
}

/// What the live screen asks of the chat.
enum AssistantOrder: Equatable {
    /// The chat only reports while someone watches.
    case watch(Bool)
    case ask(String)
    case stop
    case answer(String, isAllowed: Bool)

    var value: [String: Any] {
        switch self {
        case .watch(let isOn): ["type": "watch", "on": isOn]
        case .ask(let text): ["type": "ask", "text": text]
        case .stop: ["type": "stop"]
        case .answer(let id, let isAllowed): ["type": "answer", "id": id, "allow": isAllowed]
        }
    }
}
