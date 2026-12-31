import Foundation
import Testing
@testable import RemoteCodex

private func line(_ method: String, _ params: [String: Any], id: String? = nil) -> String {
    var notification: [String: Any] = ["method": method, "params": params]
    if let id { notification["id"] = id }
    return String(decoding: try! JSONSerialization.data(withJSONObject: ["notification": notification]), as: UTF8.self)
}
private func turn(_ id: String, _ status: String, _ text: String? = nil, error: String? = nil) -> [String: Any] {
    var turn: [String: Any] = ["id": id, "status": status, "items": text.map { [["id": "u", "type": "userMessage"], ["id": "a", "type": "agentMessage", "text": $0], ["id": "r", "type": "reasoning"]] } ?? []]
    if let error { turn["error"] = ["message": error] }
    return turn
}
private let chat = RunningChat(id: "one", turn: "t1", title: "Fix the login", agent: "Claude Code", provider: "claude")

struct AwayLogTests {
    @Test func tellsTheAnswerOnce() {
        var log = AwayLog([chat])
        #expect(log.read(line("item/agentMessage/delta", ["threadId": "one", "delta": "Do"])) == nil)
        #expect(log.read(line("turn/completed", ["threadId": "other", "turn": turn("t9", "completed", "No")])) == nil)
        let end = line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed", "**Done.** The login works.")])
        #expect(log.read(end) == AwayNews(kind: .finished, chat: chat, text: "Done. The login works."))
        #expect(log.chats.isEmpty)
        #expect(log.read(end) == nil)
    }

    @Test func remembersTheLastMessageForAnEndWithoutText() {
        var log = AwayLog([chat])
        #expect(log.read(line("item/completed", ["threadId": "one", "item": ["type": "agentMessage", "text": "First"]])) == nil)
        #expect(log.read(line("item/completed", ["threadId": "one", "item": ["type": "agentMessage", "text": "All tests pass."]])) == nil)
        #expect(log.read(line("item/completed", ["threadId": "one", "item": ["type": "commandExecution", "command": "ls"]])) == nil)
        #expect(log.read(line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed")]))?.text == "All tests pass.")
        var silent = AwayLog([chat])
        #expect(silent.read(line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed")]))?.text == "The answer is ready.")
    }

    @Test func tellsProblemsAndQuestionsButNotAStop() {
        var failed = AwayLog([chat]), stopped = failed, asked = failed, question = failed
        let news = failed.read(line("turn/completed", ["threadId": "one", "turn": turn("t1", "failed", error: "HTTP 529")]))
        #expect(news?.kind == .failed && news?.text == "HTTP 529")
        #expect(stopped.read(line("turn/completed", ["threadId": "one", "turn": turn("t1", "interrupted", "Half")])) == nil)
        #expect(stopped.chats.isEmpty)
        let approval = asked.read(line("item/commandExecution/requestApproval", ["threadId": "one", "reason": "Bash", "command": "Bash\nrm -rf build"], id: "r1"))
        #expect(approval?.kind == .asks && approval?.text == "Needs your OK: Bash: rm -rf build")
        let choice = question.read(line("item/tool/requestUserInput", ["threadId": "one", "reason": "AskUserQuestion", "questions": [["id": "0", "question": "Which color?"]]], id: "r2"))
        #expect(choice?.text == "Which color?")
    }

    @Test func learnsTheTurnOfAMessageThatWasJustSent() {
        var log = AwayLog([RunningChat(id: "one")])
        #expect(log.check("one", latest: turn("t0", "completed", "An old answer")) == nil)
        #expect(log.read(line("turn/started", ["threadId": "one", "turn": ["id": "t1"]])) == nil)
        #expect(log.chats.first?.turn == "t1")
        #expect(log.check("one", latest: turn("t0", "completed", "An old answer")) == nil)
        #expect(log.check("one", latest: turn("t1", "completed", "New"))?.text == "New")
        var checked = AwayLog([RunningChat(id: "one")])
        #expect(checked.check("one", latest: turn("t2", "inProgress")) == nil)
        #expect(checked.chats.first?.turn == "t2")
    }

    @Test func thePagesLastWordNeverBringsBackAFinishedTurn() {
        var log = AwayLog([chat, RunningChat(id: AwayLog.unsent)])
        #expect(log.chats == [chat])
        _ = log.read(line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed", "Done")]))
        let next = RunningChat(id: "two", turn: "t5")
        log.update([chat, next, RunningChat(id: AwayLog.unsent)])
        #expect(log.chats == [next])
    }

    @Test(arguments: [
        ("## Result\n\n- **All** tests pass\n- See [the file](src/a.ts:3)\n", "Result All tests pass See the file"),
        ("Run this:\n```bash\nnpm test\n```\nThen `ls`.", "Run this: npm test Then ls."),
        ("2 * 3 = 6 and snake_case stays", "2 * 3 = 6 and snake_case stays")
    ]) func showsMarkdownAsPlainText(_ text: String, _ plain: String) { #expect(PlainText.short(text) == plain) }

    @Test func shortensLongAnswers() {
        let text = PlainText.short(String(repeating: "word ", count: 100))
        #expect(text.count <= 180 && text.hasSuffix("word…"))
    }

    @Test func holdsLinesUntilThereAreTooMany() {
        var held = HeldLines(limit: 10)
        held.add("12345"); held.add("67890")
        #expect(held.take() == ["12345", "67890"] && held.take().isEmpty)
        held.add("12345"); held.add("678901"); held.add("1")
        #expect(held.isFull && held.take().isEmpty && !held.isFull)
    }

    @Test func readsWhatThePageReports() {
        #expect(RunningChat(["id": "one", "turn": NSNull(), "title": "A", "agent": "Codex", "provider": "codex"]) == RunningChat(id: "one", title: "A", agent: "Codex", provider: "codex"))
        #expect(RunningChat(["turn": "t"]) == nil && RunningChat("one") == nil)
    }
}

@MainActor
private final class FakeTime: AwayTime {
    var expired: () -> Void = {}, workExpired: () -> Void = {}
    var isHolding = false, isWorking = false, looks = 0, holds = 0
    var supportsWork = true
    func hold(_ expired: @escaping () -> Void) { isHolding = true; holds += 1; self.expired = expired }
    func letGo() { isHolding = false }
    func work(on chats: [RunningChat], _ expired: @escaping () -> Void) { isWorking = supportsWork; workExpired = expired }
    func workDone() { isWorking = false }
    func lookLater() { looks += 1 }
    func noLook() { looks = 0 }
}

@MainActor
private final class FakeNotices: AwayNotices {
    var allowed = true, news: [AwayNews] = [], waiting: [String] = [], cleared = 0, granted: (() -> Void)?
    func ask(_ granted: @escaping () -> Void) { self.granted = granted }
    func tell(_ news: AwayNews, server: UUID) { self.news.append(news) }
    func stillWorking(_ chat: RunningChat, server: UUID) { waiting.append(chat.id) }
    func clear() { cleared += 1 }
}

/// A companion that answers from a list of turns.
private final class FakeLink: LineLink, @unchecked Sendable {
    let turns: @Sendable () -> [String: Any]
    private(set) var methods: [String] = []
    private(set) var isClosed = false
    private var onLine: @Sendable (String) -> Void = { _ in }
    private var onClosed: @Sendable (String) -> Void = { _ in }
    init(_ turns: @escaping @Sendable () -> [String: Any]) { self.turns = turns }
    func open(onLine: @escaping @Sendable (String) -> Void, onClosed: @escaping @Sendable (String) -> Void) async throws { self.onLine = onLine; self.onClosed = onClosed }
    func send(_ line: String, completion: @escaping @Sendable (Error?) -> Void) throws {
        let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! [String: Any], id = request["id"] as! Int
        let params = request["params"] as! [String: Any], method = params["method"] as? String ?? request["method"] as! String
        methods.append(method)
        let result: [String: Any] = method == "thread/turns/list" ? ["data": [turns()]] : ["thread": ["id": "one"]]
        onLine(String(decoding: try JSONSerialization.data(withJSONObject: ["id": id, "result": result]), as: UTF8.self))
        completion(nil)
    }
    func say(_ line: String) { onLine(line) }
    func drop() { onClosed("Gone") }
    func close() { isClosed = true }
}

@MainActor
struct AwayWatchTests {
    private let time = FakeTime(), notices = FakeNotices(), server = UUID()
    private let defaults = UserDefaults(suiteName: "away-tests-" + UUID().uuidString)!
    private func watch(grace: Duration = .milliseconds(60)) -> AwayWatch {
        AwayWatch(time: time, notices: notices, defaults: defaults, grace: grace, interval: .milliseconds(20))
    }
    private func until(_ done: () -> Bool) async {
        for _ in 0..<200 where !done() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func listensOnThePagesConnectionAndKeepsItForAWhileAfterTheAnswer() async {
        let away = watch()
        var released = false
        away.working([chat])
        #expect(time.isWorking)
        away.left(server, connect: nil) { released = true }
        away.settled([chat])
        await until { !time.isHolding }
        // The longer time carries on alone.
        #expect(time.isWorking && !released)
        away.received(line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed", "Done")]))
        #expect(notices.news.map(\.text) == ["Done"])
        #expect(time.isHolding && !time.isWorking && !released)
        await until { released }
        #expect(released && !time.isHolding && notices.waiting.isEmpty)
    }

    @Test func comingRightBackKeepsTheConnection() async {
        let away = watch()
        var released = false
        away.left(server, connect: nil) { released = true }
        #expect(time.isHolding)
        away.returned()
        #expect(!time.isHolding && !away.isAway && notices.cleared == 1)
        try? await Task.sleep(for: .milliseconds(120))
        #expect(!released)
        away.received(line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed", "Done")]))
        #expect(notices.news.isEmpty)
    }

    @Test func knowsWhenEverythingHasArrived() async {
        let away = watch()
        #expect(!away.isDone)
        away.working([chat])
        away.left(server, connect: nil) {}
        away.settled([chat])
        #expect(!away.isDone)
        away.received(line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed", "Done")]))
        #expect(away.isDone)
        away.returned()
        #expect(!away.isDone)
    }

    @Test func letsGoWhenNothingIsRunning() async {
        let away = watch()
        var released = false
        away.working([])
        away.left(server, connect: nil) { released = true }
        await until { released }
        #expect(released && !time.isHolding && time.looks == 0)
    }

    @Test func connectsAgainWhenTheConnectionBreaks() async {
        let away = watch(grace: .seconds(5))
        let states = Steps([turn("t1", "inProgress"), turn("t1", "inProgress"), turn("t1", "completed", "Back online")])
        let link = FakeLink { states.next() }
        var tries = 0
        away.working([chat])
        away.left(server, connect: { tries += 1; if tries == 1 { throw SSHFailure.unreachable("No network") }; return link }) {}
        away.lost()
        await until { !notices.news.isEmpty }
        #expect(notices.news.map(\.text) == ["Back online"])
        #expect(tries == 2 && link.methods.prefix(3) == ["initialize", "thread/read", "thread/turns/list"])
        await until { link.isClosed }
        #expect(link.isClosed)
    }

    @Test func hearsAnAnswerOnItsOwnConnection() async {
        let away = watch(grace: .seconds(5))
        let link = FakeLink { turn("t1", "inProgress") }
        away.working([RunningChat(id: "one", turn: "t1", provider: "codex")])
        away.left(server, connect: { link }) {}
        away.lost()
        await until { link.methods.contains("thread/turns/list") }
        #expect(link.methods.contains("thread/resume"))
        link.say(line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed", "Heard")]))
        await until { !notices.news.isEmpty }
        #expect(notices.news.map(\.text) == ["Heard"])
        away.returned()
        await until { link.isClosed }
        #expect(link.isClosed)
    }

    @Test func saysSoWhenTheTimeIsOverAndLooksLater() async {
        time.supportsWork = false
        let away = watch(grace: .seconds(5))
        var released = false
        let link = FakeLink { turn("t1", "completed", "Much later") }
        away.working([chat])
        away.left(server, connect: { link }) { released = true }
        time.expired()
        #expect(released && notices.waiting == ["one"] && time.looks == 1 && !time.isHolding)
        await away.lookNow { _ in nil }
        #expect(notices.news.map(\.text) == ["Much later"])
        #expect(defaults.data(forKey: "away") == nil)
    }

    @Test func looksAgainAfterTheAppWasClosed() async {
        defaults.set(try? JSONEncoder().encode(AwayWatch.Saved(server: server, chats: [chat])), forKey: "away")
        let states = Steps([turn("t1", "inProgress"), turn("t1", "completed", "Finally")])
        var asked: [UUID] = []
        await watch().lookNow { asked.append($0); return { FakeLink { states.next() } } }
        #expect(notices.news.isEmpty && time.looks == 1 && asked == [server])
        await watch().lookNow { _ in { FakeLink { states.next() } } }
        #expect(notices.news.map(\.text) == ["Finally"])
        // Without the key there is nothing to do, and nothing is forgotten.
        defaults.set(try? JSONEncoder().encode(AwayWatch.Saved(server: server, chats: [chat])), forKey: "away")
        await watch().lookNow { _ in nil }
        #expect(defaults.data(forKey: "away") != nil)
    }

    @Test func aLongerTimeThatEndsGetsAShortOne() {
        let away = watch(grace: .seconds(5))
        away.working([chat])
        away.left(server, connect: nil) {}
        time.letGo()
        time.isWorking = false
        time.workExpired()
        #expect(time.isHolding && notices.waiting.isEmpty)
        time.expired()
        #expect(notices.waiting == ["one"])
    }

    @Test func staysQuietWithoutPermissionAndStartsOnceItIsGiven() {
        notices.allowed = false
        let away = watch()
        away.working([chat])
        #expect(!time.isWorking)
        notices.allowed = true
        notices.granted?()
        #expect(time.isWorking)
        notices.allowed = false
        away.left(server, connect: nil) {}
        away.settled([chat])
        away.received(line("turn/completed", ["threadId": "one", "turn": turn("t1", "completed", "Done")]))
        #expect(notices.news.isEmpty)
    }
}

private final class Steps: @unchecked Sendable {
    private var steps: [[String: Any]]
    init(_ steps: [[String: Any]]) { self.steps = steps }
    func next() -> [String: Any] { steps.count > 1 ? steps.removeFirst() : steps[0] }
}
