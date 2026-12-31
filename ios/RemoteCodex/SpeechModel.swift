import CTranscribe
import Dispatch
import Foundation
import Synchronization

enum SpeechFailure: LocalizedError {
    /// The app left the screen, where iOS does not allow the GPU to be used.
    case paused
    case unusable(String)

    var errorDescription: String? {
        switch self {
        case .paused: "Dictation continues when the app is open."
        case .unusable(let reason): "Could not turn your speech into text: \(reason)"
        }
    }
}

/// Runs the voice model on this phone with transcribe.cpp. Its calls block, so they get a queue of their own.
actor SpeechModel {
    private final class Pause: Sendable { let requested = Atomic(false) }

    private let queue = DispatchSerialQueue(label: "speech-model", qos: .userInitiated)
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }
    private let file: URL
    private let pause = Pause()
    private var model: OpaquePointer?
    private var session: OpaquePointer?

    init(file: URL) { self.file = file }

    deinit {
        transcribe_session_free(session)
        transcribe_model_free(model)
    }

    /// Stops a running transcription and refuses new ones until it is called with `false`.
    nonisolated func setPaused(_ paused: Bool) { pause.requested.store(paused, ordering: .relaxed) }

    func load() throws {
        guard !pause.requested.load(ordering: .relaxed) else { throw SpeechFailure.paused }
        guard session == nil else { return }
        do {
            var options = transcribe_model_load_params()
            transcribe_model_load_params_init(&options)
            #if targetEnvironment(simulator)
            options.backend = TRANSCRIBE_BACKEND_CPU
            #endif
            try check(transcribe_model_load_file(file.path, &options, &model))
            try check(transcribe_session_init(model, nil, &session))
            transcribe_set_abort_callback(session, { pause in
                Unmanaged<Pause>.fromOpaque(pause!).takeUnretainedValue().requested.load(ordering: .relaxed)
            }, Unmanaged.passUnretained(pause).toOpaque())
        } catch {
            unload()
            throw error
        }
    }

    func unload() {
        transcribe_session_free(session)
        transcribe_model_free(model)
        session = nil
        model = nil
    }

    /// Writes down 16 kHz mono speech, leaving out fillers such as "um".
    func text(from samples: [Float]) throws -> String {
        // The model refuses clips too short to hold a word.
        guard samples.count >= 1_600 else { return "" }
        try load()
        var options = transcribe_run_params()
        transcribe_run_params_init(&options)
        options.timestamps = TRANSCRIBE_TIMESTAMPS_NONE
        options.transcript_style = TRANSCRIBE_TRANSCRIPT_STYLE_CLEAN
        let status = transcribe_run(session, samples, Int32(samples.count), &options)
        // A cut-off result still holds everything written so far.
        if status != TRANSCRIBE_ERR_OUTPUT_TRUNCATED {
            do { try check(status) } catch {
                unload()
                throw pause.requested.load(ordering: .relaxed) ? SpeechFailure.paused : error
            }
        }
        return String(cString: transcribe_full_text(session)).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func check(_ status: transcribe_status) throws {
        guard status != TRANSCRIBE_OK else { return }
        throw SpeechFailure.unusable(String(cString: transcribe_status_string(Int32(status.rawValue))))
    }
}
