import CryptoKit
import Foundation

/// Downloads the voice model once and keeps it on the phone. The download goes on while the app is in the background.
final class SpeechModelFile: NSObject, URLSessionDownloadDelegate {
    // Cohere Transcribe 2 Nano (Apache-2.0), converted for transcribe.cpp. Keep in step with SpeechModelFile.kt.
    static let source = URL(string: "https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/e964315c3683c5c767418452ccce0819f455ac11/cohere-transcribe-2.0-nano-Q4_K_M.gguf")!
    static let bytes: Int64 = 334_728_224
    static let sha256 = "96685bb54510d43e6cd7c729d02931a232466721cc4de3cec5d5d4f3438bcf81"

    static let location = URL.applicationSupportDirectory.appending(path: "speech/\(source.lastPathComponent)")

    /// Called on the main queue with how much has arrived, from 0 to 1.
    var onProgress: ((Double) -> Void)?
    /// Called on the main queue when the download ended, with the reason if it failed.
    var onEnd: ((String?) -> Void)?
    private var resumeData: Data?
    private var problem: String?
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.background(withIdentifier: (Bundle.main.bundleIdentifier ?? "") + ".speech-model")
        configuration.isDiscretionary = false
        return URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    }()

    var isReady: Bool { FileManager.default.fileExists(atPath: Self.location.path) }

    /// Finds a download that was started before the app was closed.
    func isDownloading() async -> Bool { await !session.allTasks.isEmpty }

    func download() {
        let task = resumeData.map(session.downloadTask(withResumeData:)) ?? session.downloadTask(with: Self.source)
        resumeData = nil
        task.countOfBytesClientExpectsToReceive = Self.bytes
        task.resume()
    }

    func cancel() {
        session.getAllTasks { $0.forEach { $0.cancel() } }
    }

    static func install(_ download: URL) throws {
        let digest = SHA256.hash(data: try Data(contentsOf: download, options: .alwaysMapped))
        guard digest.map({ String(format: "%02x", $0) }).joined() == sha256 else { throw CocoaError(.fileReadCorruptFile) }
        var location = location
        try FileManager.default.createDirectory(at: location.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? FileManager.default.removeItem(at: location)
        try FileManager.default.moveItem(at: download, to: location)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try location.setResourceValues(values)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData written: Int64,
                    totalBytesWritten total: Int64, totalBytesExpectedToWrite expected: Int64) {
        onProgress?(min(1, Double(total) / Double(Self.bytes)))
    }

    // The file is gone when this returns, so it is checked and moved here.
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo file: URL) {
        do { try Self.install(file) } catch CocoaError.fileReadCorruptFile {
            problem = "The voice model did not arrive complete. Try again."
        } catch { problem = "The voice model could not be saved: \(error.localizedDescription)" }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let stopped = (error as? URLError)?.code == .cancelled
        resumeData = (error as? URLError)?.downloadTaskResumeData
        onEnd?(stopped ? nil : problem ?? error.map { "The voice model could not be downloaded: \($0.localizedDescription)" })
        problem = nil
    }
}
