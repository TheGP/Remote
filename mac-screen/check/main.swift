import AppKit
import CoreImage
import VideoToolbox

// Acts as the phone: starts the helper given as the first argument, watches it for a few seconds and saves the last picture.
// Usage: check <helper> <socket> <picture.png> [seconds of extra delay]
signal(SIGPIPE, SIG_IGN)
let arguments = CommandLine.arguments
let process = Process(), input = Pipe(), output = Pipe()
process.executableURL = URL(filePath: arguments[1])
process.arguments = ["--connect", arguments[2]]
process.standardInput = input
process.standardOutput = output
try process.run()
let extra = arguments.count > 4 ? Double(arguments[4])! : 0
let later = DispatchQueue(label: "later")
func send(_ message: [String: Any]) { later.asyncAfter(deadline: .now() + extra) { input.fileHandleForWriting.write(ScreenWire.pack(message)) } }

var reader = ScreenWire.Reader(), decoder = ScreenDecoder(), session: VTDecompressionSession?
var asked: ContinuousClock.Instant?, delays: [Double] = []
var frames = 0, keys = 0, bytes = 0, last: CVPixelBuffer?, failures = 0, first: Double?
let clock = ContinuousClock(), opened = clock.now
var began: ContinuousClock.Instant?
func seconds(_ time: Duration) -> Double { Double(time.components.seconds) + Double(time.components.attoseconds) / 1e18 }
func elapsed() -> Double { began.map { seconds(clock.now - $0) } ?? 0 }
send(["type": "start", "longestSide": 1920])
let script: [(Double, [[String: Any]])] = [
    (1.0, [["type": "move", "x": 700.0, "y": 500.0], ["type": "button", "button": "left", "down": true, "clicks": 1, "x": 700.0, "y": 500.0],
           ["type": "button", "button": "left", "down": false, "clicks": 1, "x": 700.0, "y": 500.0]]),
    (1.4, [["type": "text", "text": "Hello Duo, 你好 🙂"]]), (1.8, [["type": "scroll", "dx": 0.0, "dy": -240.0]]), (2.2, [["type": "refresh"]])
]
func play() { for (time, messages) in script { later.asyncAfter(deadline: .now() + time) { messages.forEach(send) } } }

// The connection itself may take a while, so the time starts with the first answer.
while elapsed() < 6 {
    let data = output.fileHandleForReading.availableData
    guard !data.isEmpty else { print("The helper closed the connection."); break }
    if began == nil {
        began = clock.now
        print("connected after \(Int(seconds(clock.now - opened) * 1000)) ms")
        play()
    }
    reader.append(data)
    while let (kind, content) = try reader.next() {
        switch kind {
        case .message:
            let message = try JSONSerialization.jsonObject(with: content) as? [String: Any] ?? [:]
            if message["type"] as? String == "pong", let sent = asked { delays.append(seconds(clock.now - sent) * 1000); asked = nil }
            else { print(String(decoding: content, as: UTF8.self)) }
        case .format:
            try decoder.use(ScreenWire.Format(content))
            session = nil
            VTDecompressionSessionCreate(allocator: nil, formatDescription: decoder.format!, decoderSpecification: nil,
                                         imageBufferAttributes: [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA] as CFDictionary, outputCallback: nil, decompressionSessionOut: &session)
        case .frame:
            let frame = try ScreenWire.Frame(content)
            frames += 1; bytes += content.count; if frame.isKey { keys += 1 }
            first = first ?? elapsed()
            if let session, let sample = try decoder.sample(frame) {
                VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { status, _, image, _, _ in
                    if status == noErr, let image { last = image } else { failures += 1 }
                }
            }
            send(["type": "ack", "number": Int(frame.number)])
            if asked == nil, frames % 10 == 0 { asked = clock.now; send(["type": "ping", "id": frames]) }
        }
    }
}
print("pictures \(frames), complete ones \(keys), not decoded \(failures), \(bytes / 1024) KB, first after \(Int((first ?? 0) * 1000)) ms, size \(decoder.size ?? .zero)")
if !delays.isEmpty { print("there and back \(Int(delays.min()!)) to \(Int(delays.max()!)) ms") }
if let last {
    let image = CIImage(cvPixelBuffer: last)
    try CIContext().writePNGRepresentation(of: image, to: URL(filePath: arguments[3]), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
}
process.terminate()
exit(failures == 0 && last != nil ? 0 : 1)
