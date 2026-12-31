import BackgroundTasks
import UIKit

/// Asks iOS for time after the person has left the app.
@MainActor
final class PhoneTime: AwayTime {
    private static let prefix = Bundle.main.bundleIdentifier ?? "com.thegp.remotecodex"
    private static let look = prefix + ".look"
    private var short = UIBackgroundTaskIdentifier.invalid
    private var work: AnyObject?
    private var asked = false
    private var chats: [RunningChat] = []
    private var expired: () -> Void = {}

    // MARK: A short time

    func hold(_ expired: @escaping () -> Void) {
        let previous = short
        short = UIApplication.shared.beginBackgroundTask(withName: "Keep the chat open") { MainActor.assumeIsolated { expired() } }
        if previous != .invalid { UIApplication.shared.endBackgroundTask(previous) }
    }

    func letGo() {
        guard short != .invalid else { return }
        UIApplication.shared.endBackgroundTask(short)
        short = .invalid
    }

    // MARK: As long as an answer takes

    var isWorking: Bool { work != nil }

    func work(on chats: [RunningChat], _ expired: @escaping () -> Void) {
        self.chats = chats
        self.expired = expired
        guard #available(iOS 26.0, *) else { return }
        if let task = work as? BGContinuedProcessingTask {
            task.updateTitle(title, subtitle: subtitle)
            return
        }
        guard !asked else { return }
        asked = true
        // Each name can be registered once only, so every request gets a new one.
        let name = Self.prefix + ".work." + UUID().uuidString
        let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: name, using: .main) { [weak self] task in
            MainActor.assumeIsolated {
                guard let self, let task = task as? BGContinuedProcessingTask else { task.setTaskCompleted(success: false); return }
                self.begin(task)
            }
        }
        guard registered else { asked = false; AwayTrace.note("could not register for time"); return }
        let request = BGContinuedProcessingTaskRequest(identifier: name, title: title, subtitle: subtitle)
        do {
            try BGTaskScheduler.shared.submit(request)
            AwayTrace.note("asked for time")
        } catch {
            asked = false
            AwayTrace.note("no time: \(error)")
        }
    }

    func workDone() {
        chats = []
        guard #available(iOS 26.0, *), let task = work as? BGContinuedProcessingTask else { return }
        work = nil
        asked = false
        AwayTrace.note("gives the time back")
        task.progress.completedUnitCount = task.progress.totalUnitCount
        task.setTaskCompleted(success: true)
    }

    @available(iOS 26.0, *)
    private func begin(_ task: BGContinuedProcessingTask) {
        // The answer may have come before iOS was ready.
        guard !chats.isEmpty else { asked = false; task.setTaskCompleted(success: true); return }
        work = task
        AwayTrace.note("got time")
        task.updateTitle(title, subtitle: subtitle)
        task.progress.totalUnitCount = 1_000_000
        task.expirationHandler = { [weak self] in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.end(task) } }
        }
        Task { [weak self] in
            let start = Date.now
            // Nobody knows how long an answer takes. iOS ends work that shows no progress, so the bar gets slower but never stands still.
            while let self, work === task {
                let share = 1 - exp(-Date.now.timeIntervalSince(start) / 240)
                task.progress.completedUnitCount = max(task.progress.completedUnitCount + 1, Int64(share * 990_000))
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    @available(iOS 26.0, *)
    private func end(_ task: BGContinuedProcessingTask) {
        guard work === task else { return }
        work = nil
        asked = false
        AwayTrace.note("iOS ended the time after \(task.progress.completedUnitCount / 10_000) %")
        expired()
        task.setTaskCompleted(success: false)
    }

    private var title: String {
        let agent = chats.first?.agent ?? "The AI"
        return chats.count > 1 ? "Working in \(chats.count) chats" : "\(agent) is working"
    }
    private var subtitle: String { chats.map(\.title).joined(separator: ", ") }

    // MARK: A look now and then

    /// Has to run before the app has finished starting.
    static func registerLook(_ run: @escaping @MainActor () async -> Void) {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: look, using: .main) { task in
            let work = Task { @MainActor in
                await run()
                task.setTaskCompleted(success: !Task.isCancelled)
            }
            task.expirationHandler = { work.cancel() }
        }
    }

    func lookLater() {
        let request = BGAppRefreshTaskRequest(identifier: Self.look)
        request.earliestBeginDate = .now + 120
        do { try BGTaskScheduler.shared.submit(request) } catch { AwayTrace.note("no later look: \(error)") }
    }

    func noLook() { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.look) }
}
