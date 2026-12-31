import CoreMedia
import Foundation

/// A connection that can carry the Mac's screen.
protocol ScreenLink: AnyObject, Sendable {
    func openScreen(onData: @escaping @Sendable (Data) -> Void, onClosed: @escaping @Sendable (String?) -> Void) async throws
    func send(_ data: Data)
    func close()
}

/// Receives the Mac's screen, confirms every picture so the Mac can keep pace with the network, and sends what the person does.
final class ScreenStream: @unchecked Sendable {
    @MainActor var onMessage: (([String: Any]) -> Void)?
    @MainActor var onPicture: ((CMSampleBuffer, _ bytes: Int) -> Void)?
    @MainActor var onEnd: ((String?) -> Void)?
    private let link: any ScreenLink
    private let queue = DispatchQueue(label: "screen.stream", qos: .userInteractive)
    private var reader = ScreenWire.Reader()
    private var decoder = ScreenDecoder()

    init(_ link: any ScreenLink) { self.link = link }

    func open(longestSide: Int) async throws {
        try await link.openScreen(onData: { [weak self] data in
            guard let self else { return }
            queue.async { self.receive(data) }
        }, onClosed: { [weak self] reason in
            guard let self else { return }
            queue.async { self.end(reason) }
        })
        send(["type": "start", "longestSide": longestSide])
    }

    func send(_ message: [String: Any]) { link.send(ScreenWire.pack(message)) }

    func close() { link.close() }

    private func receive(_ data: Data) {
        reader.append(data)
        do {
            while let (kind, content) = try reader.next() {
                switch kind {
                case .message:
                    guard let message = try JSONSerialization.jsonObject(with: content) as? [String: Any] else { throw ScreenWire.Broken() }
                    DispatchQueue.main.async { self.onMessage?(message) }
                case .format: try decoder.use(ScreenWire.Format(content))
                case .frame:
                    let frame = try ScreenWire.Frame(content)
                    send(["type": "ack", "number": Int(frame.number)])
                    guard let sample = try decoder.sample(frame) else { continue }
                    DispatchQueue.main.async { self.onPicture?(sample, content.count) }
                }
            }
        } catch {
            close()
            end("The picture from the Mac could not be read.")
        }
    }

    private func end(_ reason: String?) {
        DispatchQueue.main.async {
            let report = self.onEnd
            (self.onEnd, self.onMessage, self.onPicture) = (nil, nil, nil)
            report?(reason)
        }
    }
}
