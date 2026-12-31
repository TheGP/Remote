import Foundation

/// A spoken order, cut into its steps where people say “and then”. It also works while they still speak:
/// “Go to google.com and then” already holds a whole step.
struct SpokenPlan: Equatable {
    /// Each step in the person's own words.
    let parts: [String]
    /// How many of them cannot get longer any more while the person goes on speaking.
    let finished: Int

    init(_ heard: String) {
        let (parts, isOpen) = Self.cut(heard)
        // “Okay” and “um” are no steps of their own, unless they are all there is.
        let real = parts.filter { !Self.isFiller($0) }
        self.parts = real.isEmpty ? parts : real
        finished = real.count - (isOpen && real.last == parts.last && !real.isEmpty ? 1 : 0)
    }

    private static func cut(_ text: String) -> (parts: [String], isOpen: Bool) {
        var parts: [String] = [], start = text.startIndex, from = text.startIndex
        while let match = text[from...].firstMatch(of: divider) {
            from = match.range.upperBound
            let left = clean(text[start ..< match.range.lowerBound])
            guard !left.isEmpty else { start = from; continue }
            // What someone types can hold any words. It only ends where a key or a button clearly follows.
            if left.lowercased().hasPrefix("type"), !isPressed(cut(String(text[from...])).parts.first ?? "") { continue }
            parts.append(left)
            start = from
        }
        let rest = clean(text[start...])
        return rest.isEmpty ? (parts, false) : (parts + [rest], true)
    }

    /// “and then”, the end of a sentence, or an “and” in front of something to do. The dot in google.com is no end.
    private static let divider = #/(?:[,.;!?…]*\s+(?:and\s+then|and\s+after\s+that|after\s+that|and\s+afterwards|and\s+next|then)(?:[,.…]+(?=\s|$)|(?=\s|$)))|(?:[.!?;…]+(?=\s+\S))|(?:,?\s+and(?=\s+(?:tell|show|give|let|open|launch|start|go|goto|navigate|visit|click|tap|press|hit|scroll|type|write|search|look|find|google|check|read|close|send|reply|answer|book|buy|order|pick|choose|select|copy|paste|delete|download|play|make|create|save|compare|switch|take|bring|see|put|add|fill|enter|say|ask)\s+\S))/#
        .ignoresCase()

    private static func clean(_ text: Substring) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ",;"))) }
    private static func isPressed(_ text: String) -> Bool {
        switch SpokenOrder(text) {
        case .key, .click(.some, _, _): true
        default: false
        }
    }
    private static func isFiller(_ text: String) -> Bool {
        text.lowercased().split { !$0.isLetter && !$0.isNumber && $0 != "'" }.allSatisfy { ["okay", "ok", "now", "so", "well", "please", "and", "hey", "alright"].contains($0) } || SpokenOrder(text) == .unclear
    }
}

/// Web pages that someone names in an order.
enum SpokenSite {
    private static let known: [String: String] = [
        "google": "https://www.google.com", "youtube": "https://www.youtube.com", "wikipedia": "https://www.wikipedia.org", "gmail": "https://mail.google.com",
        "google mail": "https://mail.google.com", "google maps": "https://www.google.com/maps", "google flights": "https://www.google.com/travel/flights",
        "google drive": "https://drive.google.com", "google docs": "https://docs.google.com", "google calendar": "https://calendar.google.com", "google translate": "https://translate.google.com",
        "github": "https://github.com", "chatgpt": "https://chatgpt.com", "claude": "https://claude.ai", "amazon": "https://www.amazon.com", "reddit": "https://www.reddit.com",
        "facebook": "https://www.facebook.com", "instagram": "https://www.instagram.com", "linkedin": "https://www.linkedin.com", "netflix": "https://www.netflix.com",
        "booking": "https://www.booking.com", "airbnb": "https://www.airbnb.com", "skyscanner": "https://www.skyscanner.com"
    ]

    /// “google.com”, “Google dot com slash maps” or “YouTube”. Anything else is no page.
    static func address(_ spoken: String) -> URL? {
        var name = spoken.lowercased().trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".,!?")))
        for (word, sign) in [("dot", "."), ("slash", "/")] { name = name.replacing(try! Regex("\\s*\\b\(word)\\b\\s*"), with: sign) }
        if let site = known[name.replacing(#/^the\s+|\s+(?:web\s?site|web\s?page|page|home\s?page)$/#, with: "")] { return URL(string: site) }
        name = name.replacing(#/^the\s+|\s+(?:web\s?site|web\s?page|page|home\s?page)$/#, with: "")
        guard name.wholeMatch(of: #/(?:https?://)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}(?:/[a-z0-9/._~%?=&-]*)?/#) != nil else { return nil }
        return URL(string: name.hasPrefix("http") ? name : "https://" + name)
    }

    /// Where the site itself shows what was searched for. A site that is not known here needs someone who finds its search field.
    static func search(_ words: String, on host: String) -> URL? {
        let host = host.lowercased(), (start, key): (String, String)
        func fits(_ name: String) -> Bool { host == name || host.hasSuffix("." + name) }
        if host.isEmpty || host.wholeMatch(of: #/(?:www\.)?google(?:\.[a-z]{2,3}){1,2}/#) != nil { (start, key) = ("https://www.google.com/search", "q") }
        else if fits("youtube.com") { (start, key) = ("https://www.youtube.com/results", "search_query") }
        else if fits("wikipedia.org") { (start, key) = ("https://\(host.hasPrefix("www.") || host == "wikipedia.org" ? "en.wikipedia.org" : host)/w/index.php", "search") }
        else if fits("github.com") { (start, key) = ("https://github.com/search", "q") }
        else { return nil }
        var parts = URLComponents(string: start)
        // A plus would mean a space here.
        parts?.percentEncodedQuery = key + "=" + (words.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")
        return parts?.url
    }

    static func name(_ page: URL) -> String { (page.host() ?? "").replacing(#/^www\./#, with: "") }
}
