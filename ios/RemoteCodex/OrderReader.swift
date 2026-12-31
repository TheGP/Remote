import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

/// What the phone's own small AI makes of an order that has no fixed words, such as “could you open up that Google page”.
/// It is quick, but it invents things. So it may only begin with something harmless, and only with words that were really said.
struct SpokenGuess: Equatable {
    enum Kind: String, CaseIterable { case website, search, app, scroll, other }

    /// What can be done at once, from the start of the order.
    private(set) var orders: [SpokenOrder] = []
    /// False if some of what was said is still open. The big AI does that part.
    private(set) var isAll = false

    init(_ said: String, _ steps: [(kind: Kind, target: String)]) {
        let spoken = Self.words(said), letters = spoken.joined()
        var used: Set<String> = [], isOpen = false
        for (kind, target) in steps {
            let words = Self.words(target)
            var order: SpokenOrder?
            switch kind {
            case .website:
                if let page = SpokenSite.address(target), let name = page.host()?.split(separator: ".").dropLast().last, letters.contains(name.filter { $0 != "-" }) {
                    order = .go(page)
                    used.formUnion(spoken.filter { page.absoluteString.contains($0) })
                }
            case .search:
                if !words.isEmpty, words.allSatisfy(spoken.contains), !Self.searching.isDisjoint(with: spoken), !SpokenOrder.isForTheAI(target) { order = .search(target.trimmingCharacters(in: .whitespacesAndNewlines), isWeb: !Self.web.isDisjoint(with: spoken)) }
            case .app:
                if !words.isEmpty, letters.contains(words.joined()) { order = .open(words.joined(separator: " ")) }
            case .scroll:
                if spoken.contains("scroll"), case .scroll(let x, let y) = SpokenOrder("scroll " + target) { order = .scroll(x: x, y: y) }
            case .other: break
            }
            guard let order else { isOpen = true; break }
            // The same thing twice is one of its habits.
            if !orders.contains(order) { orders.append(order) }
            used.formUnion(words)
        }
        isAll = !orders.isEmpty && !isOpen && spoken.allSatisfy { used.contains($0) || Self.small.contains($0) }
    }

    private static func words(_ text: String) -> [String] {
        text.lowercased().replacingOccurrences(of: "’", with: "'").split { !$0.isLetter && !$0.isNumber && $0 != "'" }.map(String.init)
    }
    private static let searching: Set<String> = ["search", "look", "google", "find", "check", "show", "get", "pull", "web", "internet", "online"]
    private static let web: Set<String> = ["google", "web", "internet", "online"]
    /// Words that ask for nothing more than the step itself. “Tell”, “find” or “cheapest” are not among them.
    private static let small: Set<String> = [
        "please", "could", "can", "would", "will", "you", "i", "i'd", "like", "want", "need", "to", "let's", "let", "us", "me", "maybe", "just", "quickly", "now", "okay", "ok", "um", "uh", "so", "and", "then",
        "the", "a", "an", "that", "this", "some", "my", "for", "on", "in", "at", "of", "up", "over", "there", "again", "open", "go", "goto", "take", "bring", "show", "get", "pull", "start", "launch", "visit", "navigate",
        "search", "look", "check", "google", "web", "internet", "online", "page", "website", "site", "app", "program", "browser", "scroll", "bit", "little", "further", "more", "down"
    ]

    /// Asking costs a moment, so most orders for the big AI go there directly.
    static func mayHelp(_ said: String) -> Bool {
        said.firstMatch(of: #/^\W*(?:(?:please|okay|ok|now|and|then|so|um|uh|maybe)\W+)*(?:(?:can|could|would|will)\s+you\s+|i\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|i'd\s+like\s+(?:you\s+)?to\s+|let'?s\s+|let\s+me\s+)?(?:(?:please|maybe|just|quickly)\s+)*(?:open|go|goto|take\s+me|bring|show\s+me(?!\s+(?:what|how|why|if|where|who|which))|get\s+me|look\s+(?:for|up)|search|check\s+(?:the|out)|start|launch|pull|visit|navigate|head|jump|scroll|google)\b/#.ignoresCase()) != nil
    }
}

/// Apple's language model on this phone. Phones without it leave these orders to the big AI.
enum OrderReader {
    static func prepare() {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, *), SystemLanguageModel.default.isAvailable { session().prewarm() }
        #endif
    }

    static func read(_ said: String) async -> SpokenGuess? {
        #if canImport(FoundationModels)
        guard #available(iOS 26.0, *), SystemLanguageModel.default.isAvailable else { return nil }
        // Every order is new, so words from an earlier one never get into it.
        guard let plan = try? await session().respond(to: said, generating: Plan.self).content else { return nil }
        return SpokenGuess(said, plan.steps.map { (SpokenGuess.Kind($0.kind), $0.target) })
        #else
        return nil
        #endif
    }

    #if canImport(FoundationModels)
    @available(iOS 26.0, *) private static func session() -> LanguageModelSession {
        LanguageModelSession(instructions: """
        You turn a user's spoken order for a computer into simple steps, in the order they were said. Use only the user's own words.
        Use openWebsite for a site or address, webSearch for finding something on the web, openApp for a program, scroll for a direction.
        Use other for everything that needs someone to look at the screen, to read, to compare, to click, to decide or to write something.
        """)
    }

    @available(iOS 26.0, *) @Generable fileprivate enum Kind: String { case openWebsite, webSearch, openApp, scroll, other }
    @available(iOS 26.0, *) @Generable fileprivate struct Step {
        let kind: Kind
        @Guide(description: "web address, search words, app name or direction") let target: String
    }
    @available(iOS 26.0, *) @Generable fileprivate struct Plan { @Guide(.maximumCount(3)) let steps: [Step] }
    #endif
}

#if canImport(FoundationModels)
@available(iOS 26.0, *) private extension SpokenGuess.Kind {
    init(_ kind: OrderReader.Kind) {
        self = switch kind {
        case .openWebsite: .website
        case .webSearch: .search
        case .openApp: .app
        case .scroll: .scroll
        case .other: .other
        }
    }
}
#endif
