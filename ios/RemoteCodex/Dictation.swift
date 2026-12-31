import AVFoundation
import UIKit

/// Turns speech into text for the chat page's microphone button. Everything runs on this phone.
@MainActor
final class Dictation {
    private enum Phase: Equatable { case missing, downloading(Double), ready, listening, working }

    /// Receives the new status for the page.
    var onChange: (([String: Any]) -> Void)?
    private let file = SpeechModelFile()
    private let model = SpeechModel(file: SpeechModelFile.location)
    private let microphone = Microphone()
    private var phase: Phase
    private var foreground = false
    private var starting = false
    /// Speech that has not been written down yet. It survives leaving the app.
    private var speech: [Float]?
    private var work: Task<Void, Never>?
    private var limit: Task<Void, Never>?
    private var following: Task<Void, Never>?
    /// What the page shows while the person talks. The final text replaces it.
    private var live = ""
    /// Kept until the page has placed the text, so reloading the page does not lose it.
    private var result: (id: Int, text: String)?
    private var resultCount = 0
    private let longest = Duration.seconds(600)

    init() {
        phase = file.isReady ? .ready : .missing
        file.onProgress = { [weak self] in self?.change(.downloading($0)) }
        file.onEnd = { [weak self] problem in
            guard let self else { return }
            change(file.isReady ? .ready : .missing, error: problem)
        }
        microphone.onInterrupted = { [weak self] in self?.stop() }
        if phase == .missing {
            Task { if await file.isDownloading(), phase == .missing { change(.downloading(0)) } }
        }
    }

    var status: [String: Any] { status(error: nil) }

    /// `pace` is how often the words are written down while the person speaks.
    func act(_ action: String, pace: Duration = .seconds(1)) {
        switch (action, phase) {
        case ("download", .missing):
            change(.downloading(0))
            file.download()
        case ("cancel", .downloading): file.cancel()
        case ("start", .ready): start(pace)
        // Loading takes longer than the first words, so it happens before someone speaks.
        case ("prepare", .ready): if foreground { Task { try? await model.load() } }
        case ("stop", .listening): stop()
        case ("discard", .listening):
            _ = endRecording()
            change(.ready)
        case ("placed", _):
            result = nil
            live = ""
        default: break
        }
    }

    func resume() {
        foreground = true
        model.setPaused(false)
        if speech != nil { write() }
    }

    /// Recording and the GPU both need the app on screen. What was said so far is written down on return.
    func pause() {
        foreground = false
        stop()
        model.setPaused(true)
        Task { await model.unload() }
    }

    private func start(_ pace: Duration) {
        guard !starting, result == nil else { return }
        starting = true
        Task {
            defer { starting = false }
            guard await AVAudioApplication.requestRecordPermission() else {
                change(.ready, error: "Allow the microphone for Remote in Settings to dictate.")
                return
            }
            guard foreground, phase == .ready else { return }
            do { try microphone.start() } catch {
                change(.ready, error: "The microphone could not be started: \(error.localizedDescription)")
                return
            }
            UIApplication.shared.isIdleTimerDisabled = true
            live = ""
            change(.listening)
            limit = Task { [longest] in
                guard (try? await Task.sleep(for: longest)) != nil else { return }
                stop()
            }
            following = Task { try? await follow(pace) }
        }
    }

    /// Writes along while the person talks. The part before a pause is done, so long dictation stays fast.
    /// A failure ends this quietly, because it shows up again when the final text is written.
    private func follow(_ pace: Duration) async throws {
        let clock = ContinuousClock(), least = Int(Microphone.sampleRate * min(0.5, pace / .seconds(1)))
        var done = "", start = 0, count = 0
        try await model.load()
        while true {
            let began = clock.now
            let samples = microphone.recorded(from: start)
            if samples.count - count >= least {
                let cut = SpeechPause.cut(samples)
                let text = try await model.text(from: cut.map { Array(samples[..<$0]) } ?? samples)
                try Task.checkCancellation()
                let all = [done, text].filter { !$0.isEmpty }.joined(separator: " ")
                if let cut { (done, start, count) = (all, start + cut, 0) } else { count = samples.count }
                if cut == nil, all != live {
                    live = all
                    change(.listening)
                }
                if cut != nil { continue }
            }
            // A slow phone gets as much rest as work, so it does not run hot.
            let worked = clock.now - began
            try await Task.sleep(for: max(pace - worked, worked))
        }
    }

    private func stop() {
        guard phase == .listening else { return }
        speech = endRecording()
        change(.working)
        write()
    }

    private func endRecording() -> [Float] {
        limit?.cancel()
        following?.cancel()
        UIApplication.shared.isIdleTimerDisabled = false
        return microphone.stop()
    }

    private func write() {
        guard work == nil else { return }
        work = Task {
            defer { work = nil }
            while foreground, let speech {
                do {
                    let text = try await model.text(from: speech)
                    self.speech = nil
                    if !text.isEmpty {
                        resultCount += 1
                        result = (resultCount, text)
                    }
                    change(.ready, error: text.isEmpty ? "No speech was heard." : nil)
                } catch SpeechFailure.paused {
                    continue
                } catch {
                    self.speech = nil
                    change(.ready, error: error.localizedDescription)
                }
            }
        }
    }

    private func change(_ next: Phase, error: String? = nil) {
        phase = next
        onChange?(status(error: error))
    }

    private func status(error: String?) -> [String: Any] {
        var status: [String: Any] = ["bytes": SpeechModelFile.bytes]
        switch phase {
        case .missing: status["phase"] = "missing"
        case .downloading(let progress): (status["phase"], status["progress"]) = ("downloading", progress)
        case .ready: status["phase"] = "ready"
        case .listening: status["phase"] = "listening"
        case .working: status["phase"] = "working"
        }
        if !live.isEmpty { status["live"] = live }
        if let error { status["error"] = error }
        if let result { status["result"] = ["id": result.id, "text": result.text] }
        return status
    }
}
