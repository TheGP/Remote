import AVFoundation
import Foundation
import Testing
@testable import RemoteCodex

@Suite(.serialized) struct DictationTests {
    /// To test with the real model, copy it to `tmp/speech-model.gguf` in the app's container, and a recording of the
    /// sentence in `writesDownSpeech` to `tmp/speech.wav`.
    private static let copy = URL.temporaryDirectory.appending(path: "speech-model.gguf")
    private static let recording = URL.temporaryDirectory.appending(path: "speech.wav")
    private static let canWrite = [copy, SpeechModelFile.location].contains { FileManager.default.fileExists(atPath: $0.path) }
        && FileManager.default.fileExists(atPath: recording.path)

    @Test func convertsConsecutiveBuffersWithoutGaps() throws {
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let converter = try #require(SpeechConverter(from: format))
        var speech: [Float] = []
        for part in 0..<100 {
            let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_800))
            buffer.frameLength = 4_800
            for channel in 0..<2 {
                for frame in 0..<4_800 {
                    buffer.floatChannelData![channel][frame] = sin(2 * .pi * 440 * Float(part * 4_800 + frame) / 48_000) / 2
                }
            }
            speech += converter.convert(buffer)
        }
        #expect(abs(speech.count - 160_000) < 200)
        // A gap or a click between two buffers would show up as a jump. A 440 Hz tone moves at most 0.087 a sample.
        let settled = speech.dropFirst(200)
        #expect(zip(settled, settled.dropFirst()).allSatisfy { abs($0 - $1) < 0.1 })
    }

    @Test func cutsLongSpeechOnlyAtAPause() {
        func tone(_ seconds: Double, _ volume: Float) -> [Float] {
            (0..<Int(seconds * Microphone.sampleRate)).map { sin(Float($0 % 80) * 2 * .pi / 80) * volume }
        }
        let paused = tone(7, 0.3) + tone(0.5, 0.005) + tone(6, 0.3)
        #expect(SpeechPause.cut(paused).map { (112_000...120_000).contains($0) } == true)
        #expect(SpeechPause.cut(Array(paused.prefix(180_000))) == nil)
        #expect(SpeechPause.cut(tone(20, 0.3)) == nil)
        #expect(SpeechPause.cut(tone(25, 0.3)) != nil)
        // The newest words can still change, so a pause right at the end does not count yet.
        #expect(SpeechPause.cut(tone(14, 0.3) + tone(1, 0)) == nil)
        #expect(SpeechPause.cut([]) == nil)
    }

    @Test func refusesADamagedModel() throws {
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString)
        try Data("<html>Not found</html>".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        #expect(throws: CocoaError.self) { try SpeechModelFile.install(file) }
    }

    @Test(.enabled(if: canWrite), .timeLimit(.minutes(1))) func writesDownSpeech() async throws {
        if FileManager.default.fileExists(atPath: Self.copy.path) { try SpeechModelFile.install(Self.copy) }
        // "Ask Claude Code to restart the server on port 8080, then open a pull request on GitHub."
        let samples = try Self.samples(Self.recording)
        let model = SpeechModel(file: SpeechModelFile.location)
        let clock = ContinuousClock()
        print("speech:", Double(samples.count) / Microphone.sampleRate, "s")
        print("loading:", try await clock.measure { try await model.load() })
        for _ in 0..<3 {
            var text = ""
            let time = try await clock.measure { text = try await model.text(from: samples) }
            print("writing:", time, text)
            for word in ["Claude Code", "8080", "GitHub"] { #expect(text.contains(word)) }
        }
        // Writing along reads the newest part again every second.
        for second in stride(from: 2.0, to: Double(samples.count) / Microphone.sampleRate, by: 1) {
            var text = ""
            let part = Array(samples.prefix(Int(second * Microphone.sampleRate)))
            let time = try await clock.measure { text = try await model.text(from: part) }
            print("live:", second, "s", time, text)
        }
        #expect(try await model.text(from: [Float](repeating: 0, count: 32_000)) == "")
        #expect(try await model.text(from: []) == "")

        // Leaving the app stops the model, and coming back lets it write the same speech.
        model.setPaused(true)
        await #expect(throws: SpeechFailure.self) { try await model.text(from: samples) }
        await model.unload()
        model.setPaused(false)
        #expect(try await model.text(from: samples).contains("GitHub"))
        await model.unload()
    }

    private static func samples(_ url: URL) throws -> [Float] {
        let file = try AVAudioFile(forReading: url)
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: buffer)
        return try #require(SpeechConverter(from: file.processingFormat)).convert(buffer)
    }
}
