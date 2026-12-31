import Foundation

/// Carries out one spoken order, step after step. It already begins while the person still speaks.
@MainActor
final class OrderRun {
    enum Outcome: Equatable {
        /// What happened, for the person and for the AI, such as “opened google.com”. Without it their own words say it.
        case done(String?)
        case notFound
        /// Nobody knows whether it happened, so nothing may follow.
        case silent
    }
    enum Ending: Equatable {
        case done([String])
        /// The AI does the rest. It hears what is done already.
        case ask([String])
        case silent
    }

    private let carry: (SpokenOrder, _ isFollowing: Bool) async -> Outcome
    private let read: ((String) async -> SpokenGuess?)?
    /// The parts of the order that were begun, and whether nothing of them is left.
    private var begun: [(words: String, isWhole: Bool)] = []
    private var last: Task<Outcome, Never>?
    private var deeds: [String] = []
    private var guess: (words: String, task: Task<SpokenGuess?, Never>, isReady: Bool)?
    private var plan = SpokenPlan(""), isEnding = false
    var hasBegun: Bool { !begun.isEmpty }

    init(read: ((String) async -> SpokenGuess?)?, carry: @escaping (SpokenOrder, _ isFollowing: Bool) async -> Outcome) { (self.read, self.carry) = (read, carry) }

    // MARK: While the person speaks

    /// Begins every step that cannot get longer any more, as long as it is harmless.
    func hear(_ live: String) {
        let next = SpokenPlan(live)
        guard !isEnding, next != plan else { return }
        plan = next
        advance()
    }

    private func advance() {
        guard !isEnding else { return }
        while begun.count < plan.finished, isAsBefore(plan) {
            let part = plan.parts[begun.count], order = SpokenOrder(part)
            if order.isHarmless { begin(part, [order], isWhole: true); continue }
            guard case .ask = order, let guess = ready(part) else { break }
            // What the small AI leaves open waits for the end of the order.
            begin(part, guess.orders, isWhole: guess.isAll)
        }
        // The words at the end may be all, so a guess about them is ready early.
        guard begun.allSatisfy(\.isWhole), begun.count < plan.parts.count, isAsBefore(plan), case .ask = SpokenOrder(plan.parts[begun.count]) else { return }
        prepare(plan.parts[begun.count])
    }

    /// The words before can still change a little while someone speaks. If they mean something else now, the end decides.
    private func isAsBefore(_ plan: SpokenPlan) -> Bool {
        begun.allSatisfy(\.isWhole) && plan.parts.count >= begun.count && zip(begun, plan.parts).allSatisfy { Self.isSame($0.words, $1) }
    }

    /// One guess at a time: the phone also has to write down what is said.
    private func prepare(_ words: String) {
        guard let read, guess?.words != words, guess == nil || guess?.isReady == true, SpokenGuess.mayHelp(words) else { return }
        let task = Task { await read(words) }
        guess = (words, task, false)
        Task { [weak self] in
            _ = await task.value
            guard let self, guess?.words == words else { return }
            guess?.isReady = true
            finished[words] = await task.value
            advance()
        }
    }
    private var finished: [String: SpokenGuess] = [:]
    private func ready(_ words: String) -> SpokenGuess? { finished[words].flatMap { $0.orders.isEmpty ? nil : $0 } }

    // MARK: At the end

    /// The final words decide. What was begun with the same words is not done a second time.
    func finish(_ heard: String) async -> Ending {
        isEnding = true
        plan = SpokenPlan(heard)
        let same = zip(begun, plan.parts).prefix { Self.isSame($0.words, $1) }.count
        begun.removeLast(begun.count - same)
        while begun.allSatisfy(\.isWhole), begun.count < plan.parts.count {
            let part = plan.parts[begun.count], order = SpokenOrder(part)
            switch order {
            // “… and then stop” asks for nothing more.
            case .stop, .goOn, .unclear: begin(part, [], isWhole: true)
            case .ask:
                guard let guess = await guessed(part), !guess.orders.isEmpty else { return await rest() }
                begin(part, guess.orders, isWhole: guess.isAll)
            default: begin(part, [order], isWhole: true)
            }
        }
        return await rest()
    }

    private func rest() async -> Ending {
        switch await last?.value {
        case .silent: .silent
        case .notFound: .ask(deeds)
        case .done, nil: begun.count == plan.parts.count && begun.allSatisfy(\.isWhole) ? .done(deeds) : .ask(deeds)
        }
    }

    /// The big AI is waiting, so a slow guess is worth nothing.
    private func guessed(_ words: String) async -> SpokenGuess? {
        if let known = finished[words] { return known }
        guard let read, SpokenGuess.mayHelp(words) else { return nil }
        if guess?.words != words { guess?.task.cancel(); guess = (words, Task { await read(words) }, false) }
        guard let task = guess?.task else { return nil }
        let timer = Task { try? await Task.sleep(for: .milliseconds(1500)); task.cancel() }
        defer { timer.cancel() }
        return await task.value
    }

    private func begin(_ words: String, _ orders: [SpokenOrder], isWhole: Bool) {
        begun.append((words, isWhole))
        for order in orders {
            let before = last
            last = Task {
                // Every step needs the one before it.
                if let failed = await before?.value, [.notFound, .silent].contains(failed) { return failed }
                let outcome = await carry(order, before != nil)
                if case .done(let deed) = outcome { deeds.append(deed ?? "did “\(words)”") }
                return outcome
            }
        }
    }

    // MARK: Words

    /// An address or a key has to be the same. In a search, one letter more or less is only spelling.
    static func isSame(_ one: String, _ two: String) -> Bool {
        let first = SpokenOrder(one), second = SpokenOrder(two)
        if first == second { return true }
        switch (first, second) {
        case (.search(let one, _), .search(let two, _)), (.ask(let one), .ask(let two)):
            let (one, two) = (letters(one), letters(two))
            return distance(one, two) <= max(one.count, two.count) / 8
        default: return false
        }
    }
    private static func letters(_ text: String) -> [Character] { text.lowercased().filter { $0.isLetter || $0.isNumber } }
    private static func distance(_ one: [Character], _ two: [Character]) -> Int {
        guard !one.isEmpty, !two.isEmpty else { return max(one.count, two.count) }
        var row = Array(0 ... two.count)
        for (i, a) in one.enumerated() {
            var corner = row[0]
            row[0] = i + 1
            for (j, b) in two.enumerated() { (corner, row[j + 1]) = (row[j + 1], min(row[j + 1] + 1, row[j] + 1, corner + (a == b ? 0 : 1))) }
        }
        return row[two.count]
    }
}
