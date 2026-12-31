import CoreMedia
import Foundation
import VideoToolbox

/// Compresses pictures of the screen with the Mac's video hardware.
final class Encoder {
    var onFormat: ((ScreenWire.Format) -> Void)?
    var onFrame: ((_ picture: Data, _ isKey: Bool) -> Void)?
    private var session: VTCompressionSession?
    private var codec = ScreenWire.Format.Codec.hevc
    private var format: ScreenWire.Format?
    private var size = CGSize.zero

    deinit { stop() }

    func stop() {
        if let session { VTCompressionSessionInvalidate(session) }
        session = nil
        format = nil
    }

    func set(bitRate: Int) {
        guard let session else { return }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bitRate as CFNumber)
    }

    func encode(_ buffer: CVPixelBuffer, isKey: Bool, bitRate: Int) {
        let next = CGSize(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
        if next != size { stop(); size = next }
        if session == nil { session = make(.hevc, bitRate) ?? make(.h264, bitRate) }
        guard let session else { return }
        let time = CMClockGetTime(CMClockGetHostTimeClock())
        let options = isKey || format == nil ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        VTCompressionSessionEncodeFrame(session, imageBuffer: buffer, presentationTimeStamp: time, duration: .invalid,
                                        frameProperties: options, infoFlagsOut: nil) { [weak self] status, _, sample in
            guard status == noErr, let sample else { return }
            self?.deliver(sample)
        }
    }

    private func make(_ codec: ScreenWire.Format.Codec, _ bitRate: Int) -> VTCompressionSession? {
        var session: VTCompressionSession?
        let kind = codec == .hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
        let hardware = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary
        for specification in [hardware, nil] {
            guard VTCompressionSessionCreate(allocator: nil, width: Int32(size.width), height: Int32(size.height), codecType: kind,
                                             encoderSpecification: specification, imageBufferAttributes: nil, compressedDataAllocator: nil,
                                             outputCallback: nil, refcon: nil, compressionSessionOut: &session) == noErr else { continue }
            break
        }
        guard let session else { return nil }
        self.codec = codec
        for (key, value) in [
            (kVTCompressionPropertyKey_RealTime, true), (kVTCompressionPropertyKey_AllowFrameReordering, false),
            (kVTCompressionPropertyKey_ExpectedFrameRate, 60), (kVTCompressionPropertyKey_MaxKeyFrameInterval, 100_000),
            (kVTCompressionPropertyKey_AverageBitRate, bitRate),
            (kVTCompressionPropertyKey_ColorPrimaries, kCMFormatDescriptionColorPrimaries_ITU_R_709_2),
            (kVTCompressionPropertyKey_TransferFunction, kCMFormatDescriptionTransferFunction_ITU_R_709_2),
            (kVTCompressionPropertyKey_YCbCrMatrix, kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2)
        ] as [(CFString, Any)] { VTSessionSetProperty(session, key: key, value: value as CFTypeRef) }
        VTCompressionSessionPrepareToEncodeFrames(session)
        return session
    }

    private func deliver(_ sample: CMSampleBuffer) {
        guard let block = CMSampleBufferGetDataBuffer(sample), let description = CMSampleBufferGetFormatDescription(sample),
              let picture = try? block.dataBytes() else { return }
        let notes = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
        let isKey = notes?.first?[kCMSampleAttachmentKey_NotSync] as? Bool != true
        // With every complete picture, because a phone that starts over needs both.
        if isKey, let next = sets(description) {
            format = next
            onFormat?(next)
        }
        onFrame?(picture, isKey)
    }

    private func sets(_ description: CMFormatDescription) -> ScreenWire.Format? {
        let read = codec == .hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex : CMVideoFormatDescriptionGetH264ParameterSetAtIndex
        var count = 0
        guard read(description, 0, nil, nil, &count, nil) == noErr else { return nil }
        let sets = (0 ..< count).compactMap { index -> Data? in
            var bytes: UnsafePointer<UInt8>?, size = 0
            guard read(description, index, &bytes, &size, nil, nil) == noErr, let bytes else { return nil }
            return Data(bytes: bytes, count: size)
        }
        return sets.count == count ? ScreenWire.Format(codec: codec, sets: sets) : nil
    }
}
