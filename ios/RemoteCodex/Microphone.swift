import AVFoundation
import os

/// Records speech as 16 kHz mono, the format the voice model reads.
final class Microphone {
    static let sampleRate = 16_000.0
    private let engine = AVAudioEngine()
    private let samples = OSAllocatedUnfairLock(initialState: [Float]())
    private var observers: [NSObjectProtocol] = []

    /// Called on the main queue when a call or another app takes the microphone away.
    var onInterrupted: (() -> Void)?

    func start() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .default, options: .allowBluetoothHFP)
        try session.setActive(true)
        samples.withLock { $0 = [] }
        do { try listen() } catch { _ = stop(); throw error }
        observers = [
            // Folding the phone or connecting a headset can switch microphones. Keep recording with the new one.
            NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
                guard let self else { return }
                do { try listen() } catch { onInterrupted?() }
            },
            NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] note in
                let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                if type == AVAudioSession.InterruptionType.began.rawValue { self?.onInterrupted?() }
            }
        ]
    }

    /// What was recorded after the first `start` samples.
    func recorded(from start: Int) -> [Float] { samples.withLock { Array($0.dropFirst(start)) } }

    /// Ends the recording and returns everything that was said.
    func stop() -> [Float] {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        // The completion chime respects the silent switch and never stops other audio.
        try? session.setCategory(.ambient)
        return samples.withLock { recorded in
            defer { recorded = [] }
            return recorded
        }
    }

    private func listen() throws {
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0,
              let converter = SpeechConverter(from: format) else { throw CocoaError(.featureUnsupported) }
        let samples = samples
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
            let speech = converter.convert(buffer)
            samples.withLock { $0 += speech }
        }
        engine.prepare()
        try engine.start()
    }
}

/// Finds where a long recording can be cut without splitting a word. Keep in step with SpeechPause.kt.
enum SpeechPause {
    private static let frame = Int(Microphone.sampleRate) / 10
    private static let settledAfter = 120, longest = 250, edge = 20

    /// The number of samples up to a pause, or nil while the recording is short or the person keeps talking.
    static func cut(_ samples: [Float]) -> Int? {
        let frames = samples.count / frame
        guard frames >= settledAfter else { return nil }
        let power = (0..<frames).map { index in
            samples[index * frame..<(index + 1) * frame].reduce(0) { $0 + $1 * $1 }
        }
        // A pause is 0.3 seconds that are much quieter than the rest. The newest words may still change.
        let quietest = (edge..<frames - edge).min { a, b in
            power[a - 1] + power[a] + power[a + 1] < power[b - 1] + power[b] + power[b + 1]
        }!
        let quiet = (power[quietest - 1] + power[quietest] + power[quietest + 1]) / 3
        let loud = power.reduce(0, +) / Float(frames)
        guard quiet < loud * 0.03 || frames >= longest else { return nil }
        return quietest * frame + frame / 2
    }
}

/// Converts consecutive buffers without a gap between them.
final class SpeechConverter: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let output = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Microphone.sampleRate, channels: 1, interleaved: false)!

    init?(from input: AVAudioFormat) {
        guard let converter = AVAudioConverter(from: input, to: output) else { return nil }
        self.converter = converter
    }

    func convert(_ buffer: AVAudioPCMBuffer) -> [Float] {
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * output.sampleRate / buffer.format.sampleRate) + 64
        guard let speech = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return [] }
        var given = false
        converter.convert(to: speech, error: nil) { _, status in
            status.pointee = given ? .noDataNow : .haveData
            defer { given = true }
            return given ? nil : buffer
        }
        guard let channel = speech.floatChannelData?[0] else { return [] }
        return Array(UnsafeBufferPointer(start: channel, count: Int(speech.frameLength)))
    }
}
