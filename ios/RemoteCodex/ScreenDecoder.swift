import CoreMedia
import Foundation

/// Turns received pictures into samples that iOS can show.
struct ScreenDecoder {
    private(set) var format: CMVideoFormatDescription?

    var size: CGSize? {
        format.map(CMVideoFormatDescriptionGetDimensions).map { CGSize(width: CGFloat($0.width), height: CGFloat($0.height)) }
    }

    mutating func use(_ next: ScreenWire.Format) throws {
        let pointers = next.sets.map { set in
            let copy = UnsafeMutablePointer<UInt8>.allocate(capacity: set.count)
            set.copyBytes(to: copy, count: set.count)
            return UnsafePointer(copy)
        }
        defer { pointers.forEach { $0.deallocate() } }
        var description: CMFormatDescription?
        let sizes = next.sets.map(\.count)
        let status = switch next.codec {
        case .hevc: CMVideoFormatDescriptionCreateFromHEVCParameterSets(
            allocator: nil, parameterSetCount: pointers.count, parameterSetPointers: pointers, parameterSetSizes: sizes,
            nalUnitHeaderLength: 4, extensions: nil, formatDescriptionOut: &description)
        case .h264: CMVideoFormatDescriptionCreateFromH264ParameterSets(
            allocator: nil, parameterSetCount: pointers.count, parameterSetPointers: pointers, parameterSetSizes: sizes,
            nalUnitHeaderLength: 4, formatDescriptionOut: &description)
        }
        guard status == noErr, let description else { throw ScreenWire.Broken() }
        format = description
    }

    /// Without a format there is nothing to show yet.
    func sample(_ frame: ScreenWire.Frame) throws -> CMSampleBuffer? {
        guard let format else { return nil }
        let block = try CMBlockBuffer(length: frame.picture.count)
        try frame.picture.withUnsafeBytes { try block.replaceDataBytes(with: $0) }
        let timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()), decodeTimeStamp: .invalid)
        let sample = try CMSampleBuffer(dataBuffer: block, formatDescription: format, numSamples: 1, sampleTimings: [timing], sampleSizes: [frame.picture.count])
        if let notes = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) as? [NSMutableDictionary], let first = notes.first {
            first[kCMSampleAttachmentKey_DisplayImmediately] = true
            first[kCMSampleAttachmentKey_NotSync] = !frame.isKey
        }
        return sample
    }
}
