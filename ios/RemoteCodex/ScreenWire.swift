import Foundation

/// The messages between the phone and the screen helper on the Mac. Both sides are built from this file.
/// Each one is its length, its kind and its content. Numbers are big-endian.
enum ScreenWire {
    enum Kind: UInt8 { case message = 1, format = 2, frame = 3 }
    struct Broken: Error {}

    static let longest = 16 * 1024 * 1024

    static func pack(_ kind: Kind, _ content: Data) -> Data {
        var data = Data(capacity: content.count + 5)
        data.append(number: UInt32(content.count + 1))
        data.append(kind.rawValue)
        data.append(content)
        return data
    }

    static func pack(_ message: [String: Any]) -> Data {
        pack(.message, (try? JSONSerialization.data(withJSONObject: message)) ?? Data("{}".utf8))
    }

    /// Collects bytes as they arrive and returns whole messages.
    struct Reader {
        private var bytes = Data()
        private var start = 0

        mutating func append(_ data: some Sequence<UInt8>) { bytes.append(contentsOf: data) }

        mutating func next() throws -> (kind: Kind, content: Data)? {
            guard bytes.count - start >= 5 else { compact(); return nil }
            let length = Int(bytes.number(at: start))
            guard length >= 1, length <= longest, let kind = Kind(rawValue: bytes[bytes.startIndex + start + 4]) else { throw Broken() }
            guard bytes.count - start >= 4 + length else { compact(); return nil }
            let from = bytes.startIndex + start + 5
            defer { start += 4 + length }
            return (kind, Data(bytes[from ..< from + length - 1]))
        }

        private mutating func compact() {
            guard start > 0 else { return }
            bytes = Data(bytes.dropFirst(start))
            start = 0
        }
    }

    /// What a decoder needs before the first picture.
    struct Format: Equatable {
        enum Codec: UInt8 { case hevc = 1, h264 = 2 }
        var codec: Codec
        var sets: [Data]

        var data: Data {
            var data = Data([codec.rawValue, UInt8(sets.count)])
            for set in sets { data.append(number: UInt32(set.count)); data.append(set) }
            return data
        }

        init(codec: Codec, sets: [Data]) { (self.codec, self.sets) = (codec, sets) }

        init(_ data: Data) throws {
            let data = Data(data)
            guard data.count >= 2, let codec = Codec(rawValue: data[0]) else { throw Broken() }
            var sets: [Data] = [], at = 2
            for _ in 0 ..< data[1] {
                guard data.count >= at + 4 else { throw Broken() }
                let length = Int(data.number(at: at))
                guard length > 0, data.count - at - 4 >= length else { throw Broken() }
                sets.append(Data(data[at + 4 ..< at + 4 + length]))
                at += 4 + length
            }
            guard !sets.isEmpty else { throw Broken() }
            (self.codec, self.sets) = (codec, sets)
        }
    }

    struct Frame: Equatable {
        var number: UInt32
        var isKey: Bool
        var picture: Data

        var data: Data {
            var data = Data(capacity: picture.count + 5)
            data.append(number: number)
            data.append(isKey ? 1 : 0)
            data.append(picture)
            return data
        }

        init(number: UInt32, isKey: Bool, picture: Data) { (self.number, self.isKey, self.picture) = (number, isKey, picture) }

        init(_ data: Data) throws {
            guard data.count > 5 else { throw Broken() }
            number = data.number(at: 0)
            isKey = data[data.startIndex + 4] == 1
            picture = Data(data.dropFirst(5))
        }
    }
}

private extension Data {
    mutating func append(number: UInt32) { Swift.withUnsafeBytes(of: number.bigEndian) { append(contentsOf: $0) } }
    func number(at offset: Int) -> UInt32 {
        (0 ..< 4).reduce(0) { $0 << 8 | UInt32(self[startIndex + offset + $1]) }
    }
}
