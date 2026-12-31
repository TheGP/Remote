import CoreGraphics
import ScreenCaptureKit

/// Where the pictures come from: the Mac's main display, or a drawn one for tests.
protocol PictureSource: AnyObject {
    var onPicture: ((CVPixelBuffer) -> Void)? { get set }
    var onEnd: ((String) -> Void)? { get set }
    /// The display in points, as the pointer sees it.
    var display: CGRect { get }
    func start(longestSide: Int) async throws
    func stop()
}

final class Capture: NSObject, PictureSource, SCStreamOutput, SCStreamDelegate {
    var onPicture: ((CVPixelBuffer) -> Void)?
    var onEnd: ((String) -> Void)?
    private var stream: SCStream?
    private var isStopped = false
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "screen.capture", qos: .userInteractive)
    var display: CGRect { CGDisplayBounds(CGMainDisplayID()) }

    func start(longestSide: Int) async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let main = CGMainDisplayID()
        guard let shown = content.displays.first(where: { $0.displayID == main }) ?? content.displays.first else {
            throw Failure("This Mac has no display.")
        }
        let filter = SCContentFilter(display: shown, excludingWindows: [])
        let width = Double(filter.contentRect.width) * Double(filter.pointPixelScale), height = Double(filter.contentRect.height) * Double(filter.pointPixelScale)
        let scale = min(1, Double(longestSide) / max(width, height))
        let settings = SCStreamConfiguration()
        // Video hardware needs even sizes.
        settings.width = Int(width * scale / 2) * 2
        settings.height = Int(height * scale / 2) * 2
        settings.minimumFrameInterval = CMTime(value: 1, timescale: 60)
        settings.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        settings.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        settings.colorSpaceName = CGColorSpace.itur_709
        // The phone draws the pointer itself, so it moves without waiting for the network.
        settings.showsCursor = false
        settings.queueDepth = 6
        let stream = SCStream(filter: filter, configuration: settings, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try await stream.startCapture()
        // The phone can be gone before the capture has started.
        let isLate = lock.withLock { if !isStopped { self.stream = stream }; return isStopped }
        if isLate { try? await stream.stopCapture() }
    }

    func stop() {
        let old = lock.withLock { defer { stream = nil }; isStopped = true; return stream }
        Task { try? await old?.stopCapture() }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let notes = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = notes.first?[.status] as? Int, status == SCFrameStatus.complete.rawValue, let buffer = sample.imageBuffer else { return }
        onPicture?(buffer)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        guard lock.withLock({ defer { if stream === self.stream { self.stream = nil } }; return stream === self.stream }) else { return }
        onEnd?(error.localizedDescription)
    }
}

struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}
