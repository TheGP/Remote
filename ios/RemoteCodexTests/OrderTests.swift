import Foundation
import Testing
@testable import RemoteCodex

struct SpokenPlanTests {
    @Test(arguments: [
        ("Go to google.com and then", ["Go to google.com"], 1),
        ("Go to google.com and", ["Go to google.com and"], 0),
        ("Go to Google.com.", ["Go to Google.com."], 0),
        ("Go to google.com. Then scroll", ["Go to google.com", "scroll"], 1),
        ("Go to google.com and then search for flights to Koh Samui and tell me the cheapest one", ["Go to google.com", "search for flights to Koh Samui", "tell me the cheapest one"], 2),
        ("Okay. Um. Go to YouTube, then look for jazz.", ["Go to YouTube", "look for jazz."], 1),
        ("Click Send and close the window.", ["Click Send", "close the window."], 1),
        ("Search for salt and pepper", ["Search for salt and pepper"], 0),
        ("Type hello Dana and then press return.", ["Type hello Dana", "press return."], 1),
        ("Type rock and roll and then we dance", ["Type rock and roll and then we dance"], 0),
        ("Write to Dana", ["Write to Dana"], 0), ("Um.", ["Um."], 0), ("", [], 0)
    ]) func cutsAnOrderWherePeopleSayAndThen(_ heard: String, _ parts: [String], _ finished: Int) {
        #expect(SpokenPlan(heard).parts == parts)
        #expect(SpokenPlan(heard).finished == finished)
    }

    @Test(arguments: [
        ("Go to google.com", SpokenOrder.go(URL(string: "https://google.com")!)), ("Goto Google dot com slash maps.", .go(URL(string: "https://google.com/maps")!)),
        ("Please take me to Wikipedia.", .go(URL(string: "https://www.wikipedia.org")!)), ("Open github.com, please.", .go(URL(string: "https://github.com")!)),
        ("Open YouTube", .open("youtube")), ("Go to koh samui.com", .ask("Go to koh samui.com")), ("Go to the settings.", .ask("Go to the settings.")), ("Go on.", .goOn),
        ("Search for flights to Koh Samui.", .search("flights to Koh Samui", isWeb: false)), ("Google flights to Koh Samui", .search("flights to Koh Samui", isWeb: true)),
        ("Search the web for C++ & more", .search("C++ & more", isWeb: true)), ("Look for it", .ask("Look for it"))
    ]) func knowsPagesAndSearches(_ heard: String, _ order: SpokenOrder) { #expect(SpokenOrder(heard) == order) }

    @Test func searchesWhereThePersonIs() {
        #expect(SpokenSite.search("lo-fi & jazz+1", on: "www.youtube.com")?.absoluteString == "https://www.youtube.com/results?search_query=lo%2Dfi%20%26%20jazz%2B1")
        #expect(SpokenSite.search("Ko Samui", on: "de.wikipedia.org")?.host() == "de.wikipedia.org")
        #expect(SpokenSite.search("a", on: "")?.host() == "www.google.com" && SpokenSite.search("a", on: "www.google.co.th")?.host() == "www.google.com")
        #expect(SpokenSite.search("a", on: "www.booking.com") == nil && SpokenSite.search("a", on: "google.evil.com") == nil && SpokenSite.search("a", on: "notyoutube.com") == nil)
    }
}

struct SpokenGuessTests {
    @Test func onlyDoesWhatWasReallySaid() {
        let google = URL(string: "https://www.google.com")!
        let page = SpokenGuess("Could you maybe open up that Google page", [(.website, "https://www.google.com")])
        #expect(page.orders == [.go(google)] && page.isAll)
        // Invented words and steps end it.
        let flights = SpokenGuess("Look for flights to Koh Samui", [(.search, "flights to Koh Samui"), (.website, "booking website")])
        #expect(flights.orders == [.search("flights to Koh Samui", isWeb: false)] && !flights.isAll)
        #expect(SpokenGuess("Answer the last mail from Dana", [(.other, "Dana"), (.app, "mail")]).orders.isEmpty)
        #expect(SpokenGuess("Open my mails", [(.website, "https://evil.com")]).orders.isEmpty)
        // A forgotten part is noticed.
        #expect(SpokenGuess("Go to Google, when are you opening Safari?", [(.website, "google.com"), (.search, "when are you opening Safari?")]).orders.count == 1)
        #expect(SpokenGuess("Safari was opened already", [(.search, "Safari was opened already")]).orders.isEmpty)
        let mails = SpokenGuess("Open Safari and delete all my mails", [(.app, "Safari")])
        #expect(mails.orders == [.open("safari")] && !mails.isAll)
        #expect(!SpokenGuess("Show me the cheapest flights to Samui and which one is best", [(.search, "cheapest flights to Samui")]).isAll)
    }

    @Test func mostOrdersForTheBigAIGoThereDirectly() {
        for said in ["Could you maybe open up that Google page", "I want to go to the bank page", "Let's look for flights", "Bring up the calculator", "Show me the weather"] { #expect(SpokenGuess.mayHelp(said), "\(said)") }
        for said in ["Answer the first mail", "Make the first sentence bold", "What is on the screen?", "Yes.", "Continue. I used the Mac", "Opening hours of the shop", "Check if Dana wrote back", "Look at the first picture", "Show me what is new"] { #expect(!SpokenGuess.mayHelp(said), "\(said)") }
    }
}

@MainActor
struct OrderRunTests {
    private final class Mac {
        var done: [SpokenOrder] = [], answers: [OrderRun.Outcome] = [], isSlow = false
        func carry(_ order: SpokenOrder) async -> OrderRun.Outcome {
            done.append(order)
            if isSlow { try? await Task.sleep(for: .milliseconds(100)) }
            return answers.isEmpty ? .done("step \(done.count)") : answers.removeFirst()
        }
    }
    private let google = SpokenOrder.go(URL(string: "https://google.com")!)
    private func run(_ mac: Mac, read: ((String) async -> SpokenGuess?)? = nil) -> OrderRun { OrderRun(read: read) { order, _ in await mac.carry(order) } }
    private func until(_ condition: () -> Bool) async throws { for _ in 0 ..< 40 where !condition() { try await Task.sleep(for: .milliseconds(25)) } }

    @Test func beginsWhileThePersonStillSpeaks() async throws {
        let mac = Mac(), run = run(mac)
        for live in ["Go", "Go to google", "Go to google.com"] { run.hear(live) }
        try await Task.sleep(for: .milliseconds(60))
        #expect(mac.done.isEmpty)
        run.hear("Go to google.com and then")
        try await until { !mac.done.isEmpty }
        #expect(mac.done == [google])
        run.hear("Go to google.com and then search for flights to Ko Samui and tell me")
        try await until { mac.done.count == 2 }
        // The final words are spelled a little differently. Nothing happens twice.
        let ending = await run.finish("Go to google.com, and then search for flights to Koh Samui and tell me the cheapest one.")
        #expect(mac.done == [google, .search("flights to Ko Samui", isWeb: false)])
        #expect(ending == .ask(["step 1", "step 2"]))
    }

    @Test func onlyHarmlessStepsBeginEarly() async throws {
        let mac = Mac(), run = run(mac)
        run.hear("Click Send and then go to google.com and then")
        run.hear("Type hello and then press return and then scroll")
        try await Task.sleep(for: .milliseconds(60))
        #expect(mac.done.isEmpty)
        #expect(await run.finish("Click Send and then go to google.com.") == .done(["step 1", "step 2"]))
        #expect(mac.done == [.click(name: "send", right: false, clicks: 1), google])
    }

    @Test func theFinalWordsDecide() async throws {
        let mac = Mac(), run = run(mac), bing = SpokenOrder.go(URL(string: "https://bing.com")!)
        run.hear("Go to google.com and then")
        try await until { !mac.done.isEmpty }
        #expect(await run.finish("Go to bing.com and then scroll down.") == .done(["step 1", "step 2", "step 3"]))
        #expect(mac.done == [google, bing, .scroll(x: 0, y: 600)])
    }

    @Test func aStepThatFailsLeavesTheRestToTheAI() async throws {
        let mac = Mac(), first = run(mac)
        mac.answers = [.done("opened google.com"), .notFound]
        #expect(await first.finish("Go to google.com and then click Images and then scroll down") == .ask(["opened google.com"]))
        #expect(mac.done.count == 2)
        let second = run(mac)
        mac.answers = [.silent]
        #expect(await second.finish("Open Safari and then scroll down") == .silent)
        #expect(mac.done.count == 3)
    }

    @Test func stepsWaitForEachOther() async throws {
        let mac = Mac(), run = run(mac)
        mac.isSlow = true
        run.hear("Go to google.com and then scroll down and then")
        try await Task.sleep(for: .milliseconds(40))
        #expect(mac.done == [google])
        #expect(await run.finish("Go to google.com and then scroll down and then stop") == .done(["step 1", "step 2"]))
    }

    @Test func theSmallAIOnlyBeginsWhatItUnderstood() async throws {
        let mac = Mac(), page = SpokenOrder.go(URL(string: "https://www.google.com")!)
        var asked: [String] = []
        let read: (String) async -> SpokenGuess? = { said in asked.append(said); return SpokenGuess(said, said.contains("page") ? [(.website, "https://www.google.com")] : [(.other, said)]) }
        let first = run(mac, read: read)
        // The guess is ready before the person is done.
        first.hear("Could you open that Google page")
        try await until { !asked.isEmpty }
        #expect(await first.finish("Could you open that Google page") == .done(["step 1"]))
        #expect(mac.done == [page] && asked.count == 1)
        let second = run(mac, read: read)
        #expect(await second.finish("Open the last mail from Dana") == .ask([]))
        #expect(await run(mac, read: read).finish("Answer the last mail") == .ask([]))
        #expect(mac.done.count == 1 && asked.count == 2)
        // A phone where it does not answer in time.
        let slow = run(mac, read: { _ in try? await Task.sleep(for: .seconds(20)); return nil }), began = ContinuousClock.now
        #expect(await slow.finish("Open the last mail from Dana") == .ask([]))
        #expect(.now - began < .seconds(4))
    }
}
