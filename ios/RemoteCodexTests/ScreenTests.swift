import CoreMedia
import Testing
import UIKit
@testable import RemoteCodex

struct ScreenWireTests {
    @Test func readsPacketsThatArriveInPieces() throws {
        let frame = ScreenWire.Frame(number: 7, isKey: true, picture: Data([1, 2, 3]))
        let format = ScreenWire.Format(codec: .hevc, sets: [Data([9]), Data([8, 7])])
        let bytes = ScreenWire.pack(["type": "hello"]) + ScreenWire.pack(.format, format.data) + ScreenWire.pack(.frame, frame.data)
        for size in [1, 3, 1000] {
            var reader = ScreenWire.Reader(), kinds: [ScreenWire.Kind] = [], contents: [Data] = []
            var rest = bytes[...]
            while !rest.isEmpty {
                reader.append(Data(rest.prefix(size)))
                rest = rest.dropFirst(size)
                while let (kind, content) = try reader.next() { kinds.append(kind); contents.append(content) }
            }
            #expect(kinds == [.message, .format, .frame])
            #expect(try ScreenWire.Format(contents[1]).sets == format.sets)
            let read = try ScreenWire.Frame(contents[2])
            #expect(read.number == 7 && read.isKey && read.picture == Data([1, 2, 3]))
        }
    }

    @Test(arguments: [Data([0xff, 0xff, 0xff, 0xff, 3]), Data([0, 0, 0, 1, 99]), Data([0, 0, 0, 0, 1])])
    func refusesBrokenPackets(bytes: Data) {
        var reader = ScreenWire.Reader()
        reader.append(bytes)
        #expect(throws: (any Error).self) { _ = try reader.next() }
    }

    @Test(arguments: [Data(), Data([1]), Data([1, 3, 0, 0, 0, 200, 1])]) func refusesBrokenContents(bytes: Data) {
        #expect(throws: (any Error).self) { _ = try ScreenWire.Format(bytes) }
        #expect(throws: (any Error).self) { _ = try ScreenWire.Frame(Data(bytes.prefix(2))) }
    }
}

struct ScreenGeometryTests {
    private let mac = CGSize(width: 1920, height: 1080)

    @Test func findsTheSamePointInBothDirections() {
        var geometry = ScreenGeometry(mac: mac, area: CGRect(x: 0, y: 0, width: 669, height: 500))
        for zoom in [1.0, 2.5, 6] {
            geometry.zoom(to: zoom, around: CGPoint(x: 100, y: 200))
            for point in [CGPoint(x: 0, y: 0), CGPoint(x: 960, y: 540), CGPoint(x: 1700, y: 90)] {
                let back = geometry.mac(geometry.view(point))
                #expect(abs(back.x - point.x) < 0.01 && abs(back.y - point.y) < 0.01)
            }
        }
    }

    @Test func zoomsAroundTheFingers() {
        var geometry = ScreenGeometry(mac: mac, area: CGRect(x: 0, y: 0, width: 960, height: 540))
        let place = CGPoint(x: 400, y: 200), before = geometry.mac(place)
        geometry.zoom(to: 3, around: place)
        let after = geometry.mac(place)
        #expect(abs(before.x - after.x) < 0.01 && abs(before.y - after.y) < 0.01)
        geometry.zoom(to: 0.2, around: place)
        #expect(geometry.zoom == 1 && geometry.center == CGPoint(x: 960, y: 540))
        geometry.zoom(to: 99, around: place)
        #expect(geometry.zoom == ScreenGeometry.mostZoom)
    }

    @Test func neverLeavesTheMacsScreen() {
        var geometry = ScreenGeometry(mac: mac, area: CGRect(x: 0, y: 0, width: 960, height: 540))
        geometry.zoom(to: 2, around: .zero)
        geometry.drag(by: CGPoint(x: 5000, y: 5000))
        #expect(geometry.visible == CGRect(x: 0, y: 0, width: 960, height: 540))
        geometry.drag(by: CGPoint(x: -9000, y: -9000))
        #expect(geometry.visible == CGRect(x: 960, y: 540, width: 960, height: 540))
        #expect(geometry.mac(CGPoint(x: 99_999, y: -5)) == CGPoint(x: 1919, y: geometry.clamp(CGPoint(x: 0, y: geometry.mac(CGPoint(x: 0, y: -5)).y)).y))
    }

    @Test func followsThePointerOnlyWhenMagnified() {
        var geometry = ScreenGeometry(mac: mac, area: CGRect(x: 0, y: 0, width: 960, height: 540))
        geometry.follow(CGPoint(x: 1919, y: 1079))
        #expect(geometry.center == CGPoint(x: 960, y: 540))
        geometry.zoom(to: 3, around: CGPoint(x: 480, y: 270))
        geometry.follow(CGPoint(x: 1919, y: 1079))
        #expect(geometry.visible.maxX == 1920 && geometry.visible.maxY == 1080)
        let still = geometry
        geometry.follow(CGPoint(x: geometry.center.x, y: geometry.center.y))
        #expect(geometry == still)
    }
}

struct ScreenLayoutTests {
    private struct Pose { var size: CGSize, safe: UIEdgeInsets, fold: Fold?, strip = false }
    private static let inner = CGSize(width: 669, height: 951), side = CGSize(width: 951, height: 669)
    private static let poses: [ScreenLayout.Position: [Pose]] = [
        .laptop: [Pose(size: inner, safe: UIEdgeInsets(top: 38, left: 0, bottom: 21, right: 0), fold: Fold(region: CGRect(x: 0, y: 465, width: 669, height: 21), in: CGRect(origin: .zero, size: inner)))],
        .book: [Pose(size: side, safe: UIEdgeInsets(top: 24, left: 0, bottom: 21, right: 0), fold: Fold(region: CGRect(x: 465, y: 0, width: 21, height: 669), in: CGRect(origin: .zero, size: side)))],
        .upright: [
            Pose(size: inner, safe: UIEdgeInsets(top: 38, left: 0, bottom: 21, right: 0), fold: nil),
            Pose(size: CGSize(width: 466, height: 678), safe: UIEdgeInsets(top: 0, left: 0, bottom: 21, right: 84), fold: nil, strip: true),
            Pose(size: CGSize(width: 402, height: 874), safe: UIEdgeInsets(top: 62, left: 0, bottom: 34, right: 0), fold: nil),
            Pose(size: CGSize(width: 375, height: 667), safe: UIEdgeInsets(top: 20, left: 0, bottom: 0, right: 0), fold: nil),
            Pose(size: CGSize(width: 1024, height: 1366), safe: UIEdgeInsets(top: 24, left: 0, bottom: 20, right: 0), fold: nil)
        ],
        .sideways: [
            Pose(size: side, safe: UIEdgeInsets(top: 24, left: 0, bottom: 21, right: 0), fold: nil),
            Pose(size: CGSize(width: 874, height: 402), safe: UIEdgeInsets(top: 0, left: 62, bottom: 21, right: 62), fold: nil),
            Pose(size: CGSize(width: 667, height: 375), safe: .zero, fold: nil),
            Pose(size: CGSize(width: 678, height: 466), safe: UIEdgeInsets(top: 0, left: 0, bottom: 84, right: 0), fold: nil, strip: true)
        ]
    ]

    @Test(arguments: [CGSize(width: 1920, height: 1080), CGSize(width: 1512, height: 982), CGSize(width: 1080, height: 1920)], [true, false])
    func keepsEverythingApartAndOnTheScreen(mac: CGSize, showsKeyboard: Bool) throws {
        for (position, poses) in Self.poses {
            for pose in poses {
                let bounds = CGRect(origin: .zero, size: pose.size), free = bounds.inset(by: pose.safe).insetBy(dx: -0.01, dy: -0.01)
                let layout = ScreenLayout.make(in: bounds, safe: pose.safe, fold: pose.fold, mac: mac, showsKeyboard: showsKeyboard, isFull: false, hasStrip: pose.strip)
                #expect(layout.position == position)
                #expect((layout.keyboard != nil) == showsKeyboard)
                #expect((layout.pads == nil) == (position == .sideways))
                #expect(layout.screen.width > 200 && layout.screen.height > 150)
                let parts = [layout.screen, layout.isBarFloating ? nil : layout.bar, position == .sideways ? nil : layout.keyboard, layout.pads].compactMap { $0 }
                for (index, part) in parts.enumerated() {
                    #expect(free.contains(part), "\(position) \(pose.size) \(part)")
                    if let fold = pose.fold {
                        let strip = fold.axis == .horizontal ? CGRect(x: 0, y: fold.start, width: pose.size.width, height: fold.end - fold.start)
                            : CGRect(x: fold.start, y: 0, width: fold.end - fold.start, height: pose.size.height)
                        #expect(!part.insetBy(dx: 0.1, dy: 0.1).intersects(strip))
                    }
                    for other in parts.dropFirst(index + 1) { #expect(!part.insetBy(dx: 0.1, dy: 0.1).intersects(other), "\(position) \(pose.size) \(part) \(other)") }
                }
                if let keyboard = layout.keyboard { #expect(free.contains(keyboard) && keyboard.height > 149.9) }
                if let pads = layout.pads { #expect(pads.height > 83.9) }
            }
        }
    }

    @Test func fillsTheWholeScreenAndTurnsWhenThatIsBigger() {
        let mac = CGSize(width: 1920, height: 1080)
        for pose in Self.poses.values.joined() {
            let bounds = CGRect(origin: .zero, size: pose.size)
            let layout = ScreenLayout.make(in: bounds, safe: pose.safe, fold: pose.fold, mac: mac, showsKeyboard: false, isFull: true, hasStrip: pose.strip)
            #expect(layout.screen == bounds && layout.pads == nil && layout.keyboard == nil && layout.isBarFloating)
            #expect(bounds.inset(by: pose.safe).contains(layout.bar))
            #expect(ScreenLayout.isTurned(mac, in: pose.size) == (pose.size.height > pose.size.width))
        }
        #expect(!ScreenLayout.isTurned(CGSize(width: 1080, height: 1920), in: Self.inner))
    }

    @Test func keepsAMovedKeyboardOnTheScreen() {
        let free = CGRect(x: 10, y: 20, width: 900, height: 600)
        for wanted in [CGRect(x: -500, y: -500, width: 10, height: 10), CGRect(x: 5000, y: 5000, width: 5000, height: 5000), CGRect(x: 100, y: 90, width: 400, height: 184)] {
            #expect(free.contains(ScreenLayout.floatingKeyboard(wanted, in: free)))
        }
        #expect(ScreenLayout.floatingKeyboard(CGRect(x: 100, y: 90, width: 400, height: 184), in: free) == CGRect(x: 100, y: 90, width: 400, height: 184))
    }
}

/// Short forms such as "text a", "+55 command" for a key going down and "-55" for one going up.
private func short(_ messages: [[String: Any]]) -> [String] {
    messages.map { message in
        if let text = message["text"] as? String { return "text \(text)" }
        let flags = MacKey.Flags(rawValue: message["flags"] as? Int ?? 0)
        let names = [(MacKey.Flags.shift, "shift"), (.control, "control"), (.option, "option"), (.command, "command"), (.function, "fn")].filter { flags.contains($0.0) }.map(\.1)
        return ([(message["down"] as? Bool == true ? "+" : "-") + "\(message["code"] as? Int ?? -1)"] + names).joined(separator: " ")
    }
}

struct MacKeysTests {
    private func key(_ label: String, _ page: KeyboardPage = .laptop) -> MacKey { page.rows.joined().first { $0.label == label }! }

    private func press(_ state: inout KeyboardState, _ key: MacKey) -> [String] { short(state.down(key) + state.up(key)) }

    @Test func typesLettersAndShortcuts() {
        var state = KeyboardState()
        #expect(press(&state, key("a")) == ["text a"])
        #expect(press(&state, key("1")) == ["text 1"])
        #expect(press(&state, key("←")) == ["+123 fn", "-123 fn"])
        // Tapping a modifier counts for the next key only.
        #expect(press(&state, key("shift")) == ["+56 shift"])
        #expect(press(&state, key("a")) == ["text A", "-56"])
        #expect(press(&state, key("a")) == ["text a"])
        #expect(press(&state, key("⌘")) == ["+55 command"])
        #expect(press(&state, key("c")) == ["+8 command", "-8 command", "-55"])
        #expect(state.flags == [])
    }

    @Test func holdsAModifierWhileItIsTouched() {
        var state = KeyboardState()
        #expect(short(state.down(key("⌘"))) == ["+55 command"])
        #expect(press(&state, key("tab")) == ["+48 command", "-48 command"])
        #expect(press(&state, key("tab")) == ["+48 command", "-48 command"])
        #expect(short(state.up(key("⌘"))) == ["-55"])
        #expect(state.flags == [])
    }

    @Test func keepsAModifierThatWasTappedTwice() {
        var state = KeyboardState()
        #expect(press(&state, key("shift")) + press(&state, key("shift")) == ["+56 shift"])
        #expect(press(&state, key("a")) + press(&state, key("1")) == ["text A", "text !"])
        #expect(press(&state, key("shift")) == ["-56"])
        #expect(press(&state, key("a")) == ["text a"])
    }

    @Test func capsLockChangesLettersOnly() {
        var state = KeyboardState()
        #expect(press(&state, key("caps")) == [])
        #expect(press(&state, key("a")) + press(&state, key("1")) == ["text A", "text 1"])
        _ = press(&state, key("shift"))
        #expect(press(&state, key("a")).first == "text a")
    }

    @Test func releasesAKeyEvenWhenTheModifierWentFirst() {
        var state = KeyboardState()
        _ = state.down(key("⌘"))
        #expect(short(state.down(key("c"))) == ["+8 command"])
        #expect(short(state.up(key("⌘"))) == ["-55"])
        #expect(short(state.up(key("c"))) == ["-8"])
        // Typing stays typing when a modifier comes later.
        #expect(short(state.down(key("a"))) == ["text a"])
        _ = state.down(key("⌘"))
        #expect(short(state.up(key("a"))) == [])
    }

    @Test func repeatsWithoutUsingUpTheModifier() {
        var state = KeyboardState()
        #expect(short(state.down(key("a"))) == ["text a"])
        #expect(short(state.down(key("a"), isRepeat: true)) == ["text a"])
        #expect(key("a").repeats && key("←").repeats && !key("tab").repeats && !key("shift").repeats)
    }

    @Test func releasesEverything() {
        var state = KeyboardState()
        _ = press(&state, key("shift"))
        _ = state.down(key("⌘"))
        _ = state.down(key("c"))
        #expect(short(state.releaseAll()) == ["-8", "-56", "-55"])
        #expect(state.flags == [] && short(state.releaseAll()) == [])
    }

    @Test func everyPageCanBeUsed() {
        for page in KeyboardPage.allCases {
            #expect(!page.rows.isEmpty)
            for key in page.rows.joined() {
                #expect(0 ..< 128 ~= key.code)
                #expect(!(key.name ?? key.label).isEmpty)
                if let symbol = key.symbol { #expect(UIImage(systemName: symbol) != nil, "\(symbol)") }
                if case .character(let plain, let shifted) = key.kind { #expect(plain.count == 1 && shifted.count == 1) }
            }
        }
        #expect(!KeyboardPage.pages(width: 400).contains(.laptop) && KeyboardPage.pages(width: 660).first == .laptop)
        // Shortcuts must reach the right key of the Mac.
        let paste = key("Paste", .mac), sign = key("{", .numbers)
        #expect(paste.code == 9 && paste.kind == .shortcut(.command) && sign.code == 33)
    }
}

/// Touches with places that a test decides.
private final class FakeTouch: UITouch {
    var now = CGPoint.zero, before = CGPoint.zero
    init(_ place: CGPoint) { (now, before) = (place, place) }
    func move(to place: CGPoint) { (before, now) = (now, place) }
    override func location(in view: UIView?) -> CGPoint { now }
    override func previousLocation(in view: UIView?) -> CGPoint { before }
}

@MainActor
private final class Recorder: PointerTarget {
    var pointer = CGPoint(x: 500, y: 500), events: [String] = [], scrolled = CGPoint.zero
    func movePointer(to point: CGPoint) { pointer = point }
    func press(_ isDown: Bool, right: Bool, clicks: Int) { events.append("\(right ? "right" : "left") \(isDown ? "down" : "up") \(clicks)") }
    func scroll(by move: CGPoint) { scrolled = CGPoint(x: scrolled.x + move.x, y: scrolled.y + move.y) }
    func shortcut(_ code: Int, _ flags: MacKey.Flags) { events.append("key \(code)") }
}

@MainActor
struct ThumbPadTests {
    private let recorder = Recorder(), pad = PointerPad(frame: CGRect(x: 0, y: 0, width: 300, height: 200))
    init() { pad.target = recorder }

    private func tap(_ touches: FakeTouch...) {
        pad.touchesBegan(Set(touches), with: nil)
        pad.touchesEnded(Set(touches), with: nil)
    }

    @Test func clicksWithoutMoving() {
        tap(FakeTouch(CGPoint(x: 50, y: 50)))
        #expect(recorder.events == ["left down 1", "left up 1"])
        tap(FakeTouch(CGPoint(x: 52, y: 50)))
        #expect(recorder.events.suffix(2) == ["left down 2", "left up 2"])
        tap(FakeTouch(CGPoint(x: 50, y: 50)), FakeTouch(CGPoint(x: 120, y: 50)))
        #expect(recorder.events.suffix(2) == ["right down 1", "right up 1"])
        #expect(recorder.pointer == CGPoint(x: 500, y: 500))
    }

    @Test func movesThePointerWithoutClicking() {
        let touch = FakeTouch(CGPoint(x: 50, y: 50))
        pad.touchesBegan([touch], with: nil)
        for step in 1 ... 10 { touch.move(to: CGPoint(x: 50 + step * 5, y: 50)); pad.touchesMoved([touch], with: nil) }
        pad.touchesEnded([touch], with: nil)
        #expect(recorder.pointer.x > 545 && recorder.pointer.y == 500 && recorder.events.isEmpty)
    }

    @Test func dragsAfterATap() {
        tap(FakeTouch(CGPoint(x: 50, y: 50)))
        recorder.events = []
        let touch = FakeTouch(CGPoint(x: 50, y: 50))
        pad.touchesBegan([touch], with: nil)
        touch.move(to: CGPoint(x: 90, y: 50))
        pad.touchesMoved([touch], with: nil)
        #expect(recorder.events == ["left down 1"] && recorder.pointer.x > 500)
        // Nothing may stay pressed when iOS takes the touch away.
        pad.touchesCancelled([touch], with: nil)
        #expect(recorder.events == ["left down 1", "left up 1"])
    }

    @Test func scrollsWithTwoFingers() {
        let touches = [FakeTouch(CGPoint(x: 50, y: 50)), FakeTouch(CGPoint(x: 120, y: 50))]
        pad.touchesBegan(Set(touches), with: nil)
        for touch in touches { touch.move(to: CGPoint(x: touch.now.x, y: 80)) }
        pad.touchesMoved(Set(touches), with: nil)
        #expect(recorder.scrolled.y > 30 && recorder.pointer == CGPoint(x: 500, y: 500))
        pad.touchesEnded([touches[0]], with: nil)
        // The finger that leaves last must not move the pointer.
        touches[1].move(to: CGPoint(x: 160, y: 80))
        pad.touchesMoved([touches[1]], with: nil)
        pad.touchesEnded([touches[1]], with: nil)
        #expect(recorder.pointer == CGPoint(x: 500, y: 500) && recorder.events.isEmpty)
    }

    @Test func movesExactlyWhenSlowAndFarWhenQuick() {
        #expect(PointerPad.step(CGPoint(x: 1, y: 0), seconds: 0.1) == CGPoint(x: 1, y: 0))
        #expect(PointerPad.step(CGPoint(x: 20, y: 0), seconds: 0.01).x > 60)
    }

    @Test func zoomsWhileHeldAndStaysWhenLocked() {
        let zoom = ZoomPad(frame: CGRect(x: 0, y: 0, width: 300, height: 200))
        var levels: [CGFloat] = [], places: [CGPoint] = []
        zoom.onZoom = { levels.append($0) }
        zoom.onPlace = { places.append($0) }
        zoom.layoutIfNeeded()
        let touch = FakeTouch(CGPoint(x: 150, y: 81))
        zoom.touchesBegan([touch], with: nil)
        zoom.touchesEnded([touch], with: nil)
        #expect(levels == [2.5, 1] && places.isEmpty)
        let button = zoom.subviews.compactMap { $0 as? UIButton }.first { $0.tag == 3 }!
        button.sendActions(for: .primaryActionTriggered)
        zoom.touchesBegan([touch], with: nil)
        zoom.touchesEnded([touch], with: nil)
        #expect(levels == [2.5, 1, 3] && places.count == 1)
        #expect(abs(places[0].x - 960) < 1 && abs(places[0].y - 540) < 1)
        button.sendActions(for: .primaryActionTriggered)
        #expect(levels.last == 1)
    }

    @Test func countsQuickClicksAtOnePlace() {
        var clicks = ClickCounter()
        #expect(clicks.count(at: .zero, time: 1) == 1)
        #expect(clicks.count(at: CGPoint(x: 3, y: 3), time: 1.2) == 2)
        #expect(clicks.count(at: CGPoint(x: 300, y: 3), time: 1.3) == 1)
        #expect(clicks.count(at: CGPoint(x: 300, y: 3), time: 2) == 1)
    }
}

@MainActor
struct MacKeyboardViewTests {
    private let keyboard = MacKeyboardView(frame: CGRect(x: 0, y: 0, width: 657, height: 268))
    private final class Sent { var messages: [[String: Any]] = []; var speaking: [Bool] = [] }
    private let sent = Sent()
    init() {
        keyboard.onSend = { [sent] in sent.messages.append($0) }
        keyboard.onSpeak = { [sent] in sent.speaking.append($0) }
        keyboard.layoutIfNeeded()
        sent.speaking = []
    }

    private func place(_ name: String) -> CGPoint {
        let view = keyboard.subviews.first { $0.accessibilityLabel == name && $0.accessibilityTraits.contains(.keyboardKey) }!
        return CGPoint(x: view.frame.midX, y: view.frame.midY)
    }

    @Test func typesWithTwoThumbsAtOnce() {
        let first = FakeTouch(place("q")), second = FakeTouch(place("p"))
        keyboard.touchesBegan([first], with: nil)
        keyboard.touchesBegan([second], with: nil)
        keyboard.touchesEnded([first], with: nil)
        keyboard.touchesEnded([second], with: nil)
        #expect(short(sent.messages) == ["text q", "text p"])
    }

    @Test func countsATouchBetweenKeysForTheNearestOne() {
        let left = place("g"), right = place("h")
        let touch = FakeTouch(CGPoint(x: (left.x + right.x) / 2 - 1, y: left.y))
        keyboard.touchesBegan([touch], with: nil)
        keyboard.touchesEnded([touch], with: nil)
        #expect(short(sent.messages) == ["text g"])
    }

    @Test func keepsCommandDownWhileSwitchingApps() {
        let command = FakeTouch(place("Command")), tab = FakeTouch(place("tab"))
        keyboard.touchesBegan([command], with: nil)
        for _ in 1 ... 2 { keyboard.touchesBegan([tab], with: nil); keyboard.touchesEnded([tab], with: nil) }
        keyboard.touchesCancelled([command], with: nil)
        #expect(short(sent.messages) == ["+55 command", "+48 command", "-48 command", "+48 command", "-48 command", "-55"])
    }

    @Test func speaksWhileTheKeyIsHeld() {
        let touch = FakeTouch(place("Hold to dictate"))
        keyboard.touchesBegan([touch], with: nil)
        #expect(sent.speaking == [true])
        keyboard.touchesEnded([touch], with: nil)
        #expect(sent.speaking == [true, false] && sent.messages.isEmpty)
    }

    @Test func changesPagesWithTheSpaceItHas() {
        #expect(keyboard.page == .laptop)
        keyboard.frame.size.width = 370
        keyboard.layoutIfNeeded()
        #expect(keyboard.page == .letters)
        for view in keyboard.subviews where view.accessibilityTraits.contains(.keyboardKey) {
            #expect(keyboard.bounds.contains(view.frame) && view.frame.width > 20 && view.frame.height > 20)
        }
        keyboard.frame.size.width = 657
        keyboard.layoutIfNeeded()
        #expect(keyboard.page == .laptop)
    }
}

/// Stands in for the connection to a Mac.
private final class FakeLink: ScreenLink, @unchecked Sendable {
    var receive: (@Sendable (Data) -> Void)?, end: (@Sendable (String?) -> Void)?
    private(set) var sent: [[String: Any]] = [], isClosed = false
    private let lock = NSLock()
    func openScreen(onData: @escaping @Sendable (Data) -> Void, onClosed: @escaping @Sendable (String?) -> Void) async throws { (receive, end) = (onData, onClosed) }
    func send(_ data: Data) {
        var reader = ScreenWire.Reader()
        reader.append(data)
        guard let (_, content) = try? reader.next(), let message = try? JSONSerialization.jsonObject(with: content) as? [String: Any] else { return }
        lock.withLock { sent.append(message) }
    }
    func close() { isClosed = true }
    func types() -> [String] { lock.withLock { sent.compactMap { $0["type"] as? String } } }
}

@MainActor
struct ScreenViewControllerTests {
    private final class Links { var all: [FakeLink] = [] }

    private func texts(_ view: UIView) -> [String] { ((view as? UILabel)?.isHidden == false ? [(view as! UILabel).text ?? ""] : []) + view.subviews.filter { !$0.isHidden }.flatMap(texts) }
    private func until(_ condition: () -> Bool) async throws { for _ in 0 ..< 40 where !condition() { try await Task.sleep(for: .milliseconds(50)) } }

    private func open(_ links: Links, speech: ((String) -> [String: Any])? = nil, assist: ((AssistantOrder) -> Void)? = nil, names: Bool = false, pages: Bool = false) async throws -> ScreenViewController {
        let controller = ScreenViewController(name: "Test Mac", speech: speech, assist: assist) { let link = FakeLink(); links.all.append(link); return link }
        controller.view.frame = CGRect(x: 0, y: 0, width: 669, height: 951)
        controller.view.layoutIfNeeded()
        try await until { links.all[0].types() == ["start"] }
        links.all[0].receive?(ScreenWire.pack(["type": "hello", "version": 1, "name": "Mac", "width": 1512.0, "height": 982.0, "control": true, "names": names || pages, "pages": pages]))
        try await until { controller.pointer == CGPoint(x: 756, y: 491) }
        return controller
    }

    @Test func movesThePointerOnThePhoneAndTheMac() async throws {
        let links = Links(), controller = try await open(links)
        #expect(controller.pointer == CGPoint(x: 756, y: 491))
        controller.movePointer(to: CGPoint(x: 5000, y: -10))
        #expect(controller.pointer == CGPoint(x: 1511, y: 0))
        controller.press(true, right: false, clicks: 2)
        let last = links.all[0].sent.last
        #expect(last?["type"] as? String == "button" && last?["x"] as? Double == 1511 && last?["clicks"] as? Int == 2)
        controller.pause()
    }

    @Test func saysWhatIsMissingAndStops() async throws {
        let links = Links(), controller = try await open(links)
        links.all[0].receive?(ScreenWire.pack(["type": "problem", "reason": "permission", "text": "Allow this on the Mac."]))
        try await until { links.all[0].isClosed }
        #expect(texts(controller.view).contains("Allow this on the Mac."))
        #expect(links.all.count == 1)
        controller.pause()
    }

    @Test func connectsAgainAfterAGapButNotAfterAReason() async throws {
        let links = Links(), controller = try await open(links)
        links.all[0].end?(nil)
        try await until { links.all.count == 2 }
        #expect(links.all.count == 2)
        try await until { links.all[1].types() == ["start"] }
        links.all[1].end?("The screen helper is not installed on this Mac.")
        try await until { texts(controller.view).contains("The screen helper is not installed on this Mac.") }
        #expect(texts(controller.view).contains("The screen helper is not installed on this Mac."))
        try await Task.sleep(for: .milliseconds(1200))
        #expect(links.all.count == 2)
        controller.pause()
    }

    @Test func explainsAConnectionThatStaysSilent() async throws {
        let link = FakeLink(), controller = ScreenViewController(name: "Test Mac", patience: .milliseconds(200), speech: nil) { link }
        controller.view.frame = CGRect(x: 0, y: 0, width: 669, height: 951)
        controller.view.layoutIfNeeded()
        try await until { link.isClosed }
        #expect(link.isClosed && texts(controller.view).contains { $0.hasPrefix("Test Mac did not show its screen.") })
        controller.pause()
    }

    @Test func disconnectsInTheBackground() async throws {
        let links = Links(), controller = try await open(links)
        controller.pause()
        #expect(links.all[0].isClosed)
        controller.resume()
        #expect(links.all.count == 2)
        controller.pause()
    }

    @Test func stopsOnUnreadableData() async throws {
        let links = Links(), controller = try await open(links)
        links.all[0].receive?(Data([0xff, 0xff, 0xff, 0xff, 3]))
        try await until { links.all[0].isClosed }
        #expect(texts(controller.view).contains("The picture from the Mac could not be read."))
        controller.pause()
    }

    // MARK: Orders

    private final class Orders { var all: [AssistantOrder] = [] }
    private func working(_ text: String, onScreen: Bool = true, question: Assistant.Question? = nil) -> Assistant {
        var assistant = Assistant()
        (assistant.name, assistant.text, assistant.isWorking, assistant.isOnScreen, assistant.question) = ("Claude", text, true, onScreen, question)
        return assistant
    }
    private func buttons(_ view: UIView) -> [UIButton] { (view as? UIButton).map { [$0] } ?? view.subviews.filter { !$0.isHidden }.flatMap(buttons) }
    private func tap(_ title: String, in controller: ScreenViewController) throws {
        try #require(buttons(controller.view).first { $0.configuration?.title == title }).sendActions(for: .primaryActionTriggered)
    }

    @Test func shortOrdersNeedNoAI() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, assist: { orders.all.append($0) })
        controller.carryOut("Scroll down.")
        try await until { links.all[0].sent.compactMap { $0["dy"] as? Double }.reduce(0, +) <= -599 }
        #expect(abs(links.all[0].sent.compactMap { $0["dy"] as? Double }.reduce(0, +) + 600) < 0.01)
        controller.carryOut("Type Hello Dana.")
        controller.carryOut("Click.")
        try await until { links.all[0].types().filter { $0 == "button" }.count == 2 }
        #expect(links.all[0].sent.last { $0["type"] as? String == "text" }?["text"] as? String == "Hello Dana")
        #expect(orders.all == [.watch(true)])
    }

    @Test func aNameTheMacDoesNotFindGoesToTheAI() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, assist: { orders.all.append($0) }, names: true)
        controller.carryOut("Click Send.")
        controller.carryOut("Open Safari.")
        try await until { links.all[0].types().filter { $0 == "named" }.count == 2 }
        let asked = links.all[0].sent.filter { $0["type"] as? String == "named" }
        try #require(asked.map { $0["name"] as? String } == ["send", "safari"])
        links.all[0].receive?(ScreenWire.pack(["type": "named", "id": asked[1]["id"] as! Int, "done": true]))
        links.all[0].receive?(ScreenWire.pack(["type": "named", "id": asked[0]["id"] as! Int, "done": false]))
        try await until { orders.all.count == 2 }
        #expect(orders.all == [.watch(true), .ask("Click Send.")])
    }

    /// “Go to google.com and then” is enough to begin. The AI only gets the rest, after the page is there.
    @Test func aLongOrderBeginsWhileItIsSpoken() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, speech: { _ in ["phase": "listening"] }, assist: { orders.all.append($0) }, pages: true)
        func asked() -> [[String: Any]] { links.all[0].sent.filter { $0["type"] as? String == "named" } }
        func answer(_ more: [String: Any] = [:]) { links.all[0].receive?(ScreenWire.pack(["type": "named", "id": asked().last!["id"] as! Int, "done": true].merging(more) { $1 })) }
        try #require(buttons(controller.view).first { $0.accessibilityLabel == "Speak an order" }).sendActions(for: .touchDown)
        controller.speechChanged(["phase": "listening", "live": "Go to google.com"])
        controller.speechChanged(["phase": "listening", "live": "Go to google.com and then search for flights"])
        try await until { asked().count == 1 }
        #expect(asked().last?["action"] as? String == "go" && asked().last?["address"] as? String == "https://google.com")
        answer()
        let whole = "Go to google.com and then search for flights to Koh Samui and tell me the cheapest one."
        controller.speechChanged(["phase": "ready", "result": ["id": 1, "text": whole]])
        try await until { asked().count == 2 }
        #expect(asked().last?["action"] as? String == "site")
        answer(["site": "www.google.com"])
        try await until { asked().count == 3 }
        #expect((asked().last?["address"] as? String)?.hasPrefix("https://www.google.com/search?q=flights") == true)
        #expect(orders.all == [.watch(true)])
        answer()
        try await until { orders.all.count == 2 }
        #expect(orders.all.last == .ask(whole + "\n\n(Already done: opened google.com, searched google.com for “flights to Koh Samui”. Only the rest is left.)"))
        #expect(texts(controller.view).contains(whole))
    }

    @Test func wordsForAWorkingAIStayWithIt() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, speech: { _ in ["phase": "listening"] }, assist: { orders.all.append($0) }, pages: true)
        controller.assistantChanged(working("Clicking “Send”"))
        try #require(buttons(controller.view).first { $0.accessibilityLabel == "Speak an order" }).sendActions(for: .touchDown)
        controller.speechChanged(["phase": "listening", "live": "Go to google.com and then"])
        controller.speechChanged(["phase": "ready", "result": ["id": 1, "text": "Go to google.com and then stop there."]])
        #expect(orders.all.last == .ask("Go to google.com and then stop there."))
        #expect(!links.all[0].types().contains("named"))
    }

    @Test func anOlderHelperLeavesNamesToTheAI() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, assist: { orders.all.append($0) })
        controller.carryOut("Open Safari.")
        #expect(orders.all == [.watch(true), .ask("Open Safari.")])
        #expect(!links.all[0].types().contains("named"))
    }

    @Test func touchingTheMacPausesTheAI() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, assist: { orders.all.append($0) })
        // Work in the chat alone goes on.
        controller.assistantChanged(working("Running tests", onScreen: false))
        controller.movePointer(to: CGPoint(x: 5, y: 5))
        #expect(orders.all == [.watch(true)])
        controller.assistantChanged(working("Clicking “Send”"))
        #expect(texts(controller.view).contains("Clicking “Send”"))
        controller.movePointer(to: CGPoint(x: 9, y: 9))
        controller.press(true, right: false, clicks: 1)
        #expect(orders.all == [.watch(true), .stop])
        controller.assistantChanged(Assistant())
        #expect(texts(controller.view).contains("Paused. The Mac is yours."))
        try tap("Continue", in: controller)
        guard case .ask(let text) = orders.all.last else { Issue.record("Nothing was asked."); return }
        #expect(text.hasPrefix("Continue."))
    }

    /// macOS wants the password in the middle of an order: the AI stops, the person types, and the AI goes on.
    @Test func thePasswordOfTheMacIsForThePersonOnly() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, assist: { orders.all.append($0) }, pages: true)
        func window(_ open: Bool, takesText: Bool = true) { links.all[0].receive?(ScreenWire.pack(["type": "password", "open": open, "takesText": open && takesText])) }
        func shows(_ part: String) -> Bool { texts(controller.view).contains { $0.contains(part) } }
        window(false)
        controller.carryOut("Download Teams and install it.")
        controller.assistantChanged(working("Clicking “Install”"))
        window(true)
        try await until { orders.all.last == .stop }
        #expect(orders.all.filter { $0 == .stop }.count == 1 && shows("Your Mac needs you") && shows("It asks for its password."))
        controller.assistantChanged(working("Waiting"))
        controller.assistantChanged(Assistant())
        #expect(shows("Your Mac needs you"))

        // Said out loud, it would go to the AI.
        controller.carryOut("Hunter two.")
        #expect(shows("Type it, don’t say it.") && !shows("Hunter"))
        controller.enter(password: "hunter2")
        let sent = try #require(links.all[0].sent.last { $0["type"] as? String == "password" })
        #expect(sent["text"] as? String == "hunter2" && shows("Checking…"))
        links.all[0].receive?(ScreenWire.pack(["type": "named", "id": sent["id"] as! Int, "done": false]))
        try await until { shows("The Mac did not take it here.") }
        #expect(orders.all.count == 3)

        window(false)
        try await until { orders.all.count == 4 }
        guard case .ask(let text) = orders.all.last else { Issue.record("The AI did not go on."); return }
        #expect(text.hasPrefix("Continue. macOS asked me") && !text.contains("hunter2"))
        #expect(!shows("Your Mac needs you"))
    }

    /// The field says what the password is for, and closes by itself when macOS has what it needs.
    @Test func theFieldForThePasswordOpensAndCloses() async throws {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return }
        let links = Links(), controller = try await open(links, assist: { _ in }, pages: true), window = UIWindow(windowScene: scene)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        links.all[0].receive?(ScreenWire.pack(["type": "password", "open": true, "takesText": true, "reason": "Installer is trying to install new software."]))
        try await until { controller.presentedViewController is UIAlertController }
        let alert = try #require(controller.presentedViewController as? UIAlertController)
        #expect(alert.message?.contains("Installer is trying to install new software.") == true && alert.message?.contains("not to the AI") == true)
        #expect(alert.textFields?.first?.isSecureTextEntry == true)
        try await until { alert.viewIfLoaded?.window != nil && !alert.isBeingPresented }
        links.all[0].receive?(ScreenWire.pack(["type": "password", "open": false, "takesText": false, "reason": ""]))
        try await until { controller.presentedViewController == nil }
        #expect(controller.presentedViewController == nil)
    }

    @Test(arguments: ["Now I want to cancel the popup.", "button"]) func cancellingClosesTheWindowAndEndsTheOrder(_ way: String) async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, assist: { orders.all.append($0) }, pages: true)
        func shows(_ part: String) -> Bool { texts(controller.view).contains { $0.contains(part) } }
        func cancel() throws { if way == "button" { try tap("Cancel", in: controller) } else { controller.carryOut(way) } }
        controller.assistantChanged(working("Clicking “Install”"))
        links.all[0].receive?(ScreenWire.pack(["type": "password", "open": true, "takesText": true]))
        try await until { orders.all.last == .stop }
        controller.assistantChanged(Assistant())
        try cancel()
        var asked: [[String: Any]] { links.all[0].sent.filter { $0["type"] as? String == "password" } }
        #expect(asked.count == 1 && asked[0]["cancel"] as? Bool == true && asked[0]["text"] == nil && shows("Cancelling…"))
        // An older helper cannot do it.
        links.all[0].receive?(ScreenWire.pack(["type": "named", "id": asked[0]["id"] as! Int, "done": false]))
        try await until { shows("Click Cancel in the picture.") }
        try cancel()
        links.all[0].receive?(ScreenWire.pack(["type": "named", "id": asked[1]["id"] as! Int, "done": true]))
        links.all[0].receive?(ScreenWire.pack(["type": "password", "open": false, "takesText": false]))
        try await until { shows("Cancelled.") }
        #expect(orders.all == [.watch(true), .stop] && !shows("Your Mac needs you"))
    }

    @Test func aPasswordWithoutAnOrderStartsNothing() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, assist: { orders.all.append($0) }, pages: true)
        func window(_ open: Bool, takesText: Bool = false) { links.all[0].receive?(ScreenWire.pack(["type": "password", "open": open, "takesText": takesText])) }
        window(true)
        try await until { texts(controller.view).contains { $0.contains("Answer it in the picture.") } }
        #expect(buttons(controller.view).allSatisfy { $0.configuration?.title != "Type the password" })
        #expect(buttons(controller.view).contains { $0.configuration?.title == "Cancel" })
        window(true, takesText: true)
        try await until { buttons(controller.view).contains { $0.configuration?.title == "Type the password" } }
        window(false)
        try await until { !texts(controller.view).contains("Your Mac needs you") }
        #expect(orders.all == [.watch(true)])

        // Whoever says stop does not want it to go on by itself.
        controller.assistantChanged(working("Clicking “Install”"))
        window(true)
        try await until { orders.all.last == .stop }
        controller.assistantChanged(Assistant())
        controller.carryOut("Stop.")
        window(false)
        try await until { !texts(controller.view).contains("Your Mac needs you") }
        #expect(orders.all == [.watch(true), .stop])
    }

    @Test func lookingAroundBeforeAnsweringDoesNotStopTheAI() async throws {
        let links = Links(), orders = Orders(), controller = try await open(links, assist: { orders.all.append($0) })
        controller.assistantChanged(working("", question: .init(id: "7", text: "Click “Send” in Mail?", isShort: true)))
        controller.scroll(by: CGPoint(x: 0, y: 10))
        #expect(orders.all == [.watch(true)])
        try tap("Allow once", in: controller)
        #expect(orders.all.last == .answer("7", isAllowed: true))
        // A long question has no quick yes.
        controller.assistantChanged(working("", question: .init(id: "8", text: "A long one…", isShort: false)))
        #expect(!buttons(controller.view).contains { $0.configuration?.title == "Allow once" })
    }

    @Test func spokenOrdersAndSpokenTextStayApart() async throws {
        let links = Links(), orders = Orders(), phase = Phase()
        let controller = try await open(links, speech: { phase.asked.append($0); return ["phase": "listening"] }, assist: { orders.all.append($0) })
        let talk = try #require(buttons(controller.view).first { $0.accessibilityLabel == "Speak an order" })
        talk.sendActions(for: .touchDown)
        try await Task.sleep(for: .milliseconds(450))
        talk.sendActions(for: .touchUpInside)
        #expect(phase.asked == ["start", "stop"])
        controller.speechChanged(["phase": "ready", "result": ["id": 1, "text": "Answer the first mail"]])
        #expect(orders.all.last == .ask("Answer the first mail"))
        #expect(!links.all[0].types().contains("text"))
    }

    @Test func theConversationShowsWhatWasSaidAndWhatCameOfIt() async throws {
        let links = Links(), orders = Orders(), phase = Phase(), controller = try await open(links, speech: { phase.asked.append($0); return ["phase": "ready"] }, assist: { orders.all.append($0) })
        func seen() -> [String] { shown(controller.view) }
        let talk = try #require(buttons(controller.view).first { $0.accessibilityLabel == "Speak an order" })
        func say(_ text: String) {
            talk.sendActions(for: .touchDown)
            controller.speechChanged(["phase": "listening"])
            #expect(seen().contains("Listening…"))
            controller.speechChanged(["phase": "listening", "live": "Live words"])
            #expect(seen().contains("Live words"))
            controller.speechChanged(["phase": "working", "live": "Live words"])
            controller.speechChanged(text.isEmpty ? ["phase": "ready", "error": "No speech was heard."] : ["phase": "ready", "result": ["id": 1, "text": text]])
            // The finger is still down, and a second tap would end an order that is already over.
            talk.sendActions(for: .touchCancel)
            #expect(!seen().contains("Live words"))
        }
        say("Scroll down.")
        #expect(seen().contains("Scroll down.") && seen().contains("Scrolling down."))
        say("")
        #expect(seen().contains("I didn’t hear anything. Say it again.") && !seen().contains("Scroll down."))
        say("Um.")
        #expect(seen().contains("I didn’t get that. Say it again."))
        #expect(orders.all == [.watch(true)])

        say("Answer the first mail")
        #expect(seen().contains("Answer the first mail") && seen().contains("Thinking…"))
        controller.assistantChanged(working("Clicking “Reply”"))
        #expect(seen().contains("Answer the first mail") && seen().contains("Clicking “Reply”"))
        // Nothing hides what the AI does, also when a correction was not understood.
        say("")
        #expect(seen().contains("Clicking “Reply”") && seen().contains("I didn’t hear anything. Say it again."))
        var done = Assistant()
        (done.name, done.text) = ("Claude", "Which mail do you mean?")
        controller.assistantChanged(done)
        #expect(seen().contains("Which mail do you mean?") && seen().contains("Claude"))
    }

    @Test func theConversationCutsNothingOff() async throws {
        let links = Links(), controller = try await open(links, assist: { _ in })
        func check(_ what: String) {
            controller.view.layoutIfNeeded()
            for label in labels(controller.view) where label.numberOfLines != 1 || label.text?.hasPrefix("Claude") == true || label.text == "You" {
                #expect(label.bounds.height + 0.5 >= label.sizeThatFits(CGSize(width: label.bounds.width, height: 2000)).height, "\(what): \(label.text ?? "")")
            }
        }
        controller.carryOut("Tell Dana that I am looking forward to Friday, ask if seven still works, and say that I would book the small place at the corner")
        check("working")
        controller.assistantChanged(working("", question: .init(id: "1", text: String(repeating: "Type “Does Friday still work for you?” and press Return. ", count: 4), isShort: true)))
        check("asking")
        var done = Assistant()
        (done.name, done.text) = ("Claude", "I found three mails from Dana. The newest one asks if Friday at seven works for you.")
        controller.assistantChanged(done)
        check("done")
        controller.carryOut("Um.")
        check("unclear")
    }
    private func labels(_ view: UIView) -> [UILabel] { view.isHidden ? [] : ((view as? UILabel).map { [$0] } ?? []) + view.subviews.flatMap(labels) }
    private func shown(_ view: UIView) -> [String] { view.isHidden ? [] : ((view as? UILabel)?.text.map { [$0] } ?? []) + view.subviews.flatMap(shown) }

    /// The real dictation asks for the microphone first, so it answers “ready” to a start and says “listening” a moment later.
    @Test(arguments: [true, false]) func aMicrophoneThatStartsLateKeepsListening(_ isHeld: Bool) async throws {
        let links = Links(), orders = Orders(), phase = Phase()
        let controller = try await open(links, speech: { phase.asked.append($0); return ["phase": "ready"] }, assist: { orders.all.append($0) })
        let talk = try #require(buttons(controller.view).first { $0.accessibilityLabel == "Speak an order" })
        talk.sendActions(for: .touchDown)
        if !isHeld { talk.sendActions(for: .touchUpInside) }
        controller.speechChanged(["phase": "listening"])
        try await Task.sleep(for: .milliseconds(450))
        #expect(phase.asked.filter { $0 != "status" } == ["start"])
        if !isHeld { talk.sendActions(for: .touchDown) }
        talk.sendActions(for: .touchUpInside)
        #expect(phase.asked.filter { $0 != "status" } == ["start", "stop"])
        controller.speechChanged(["phase": "working"])
        controller.speechChanged(["phase": "ready", "result": ["id": 1, "text": "Answer the first mail"]])
        #expect(orders.all.last == .ask("Answer the first mail"))
    }
    private final class Phase { var asked: [String] = [] }
}

struct SpokenOrderTests {
    @Test(arguments: [
        ("Scroll down.", SpokenOrder.scroll(x: 0, y: 600)), ("Please scroll up a little", .scroll(x: 0, y: -200)), ("Scroll to the top.", .scroll(x: 0, y: -40_000)),
        ("scroll down a lot", .scroll(x: 0, y: 1600)), ("Press Enter.", .key(code: 36, flags: [], times: 1)), ("press the escape key", .key(code: 53, flags: [], times: 1)),
        ("Press down three times", .key(code: 125, flags: .function, times: 3)), ("Press Command C.", .key(code: 8, flags: .command, times: 1)),
        ("Copy that.", .key(code: 8, flags: .command, times: 1)), ("Click.", .click(name: nil, right: false, clicks: 1)), ("Double-click here", .click(name: nil, right: false, clicks: 2)),
        ("Click Send.", .click(name: "send", right: false, clicks: 1)), ("Right click on the trash", .click(name: "the trash", right: true, clicks: 1)),
        ("Press Send", .click(name: "send", right: false, clicks: 1)), ("Open Safari.", .open("safari")), ("Open up System Settings", .open("system settings")),
        ("Type Hello, Dana.", .type("Hello, Dana")), ("Type: One. Two.", .type("One. Two.")), ("Stop!", .stop), ("Okay, stop it now.", .stop), ("Go on.", .goOn), ("Um.", .unclear), ("Uh, hmm…", .unclear), ("…", .unclear)
    ]) func runsAtOnce(_ heard: String, _ order: SpokenOrder) { #expect(SpokenOrder(heard) == order) }

    @Test func hearsThatAPasswordWindowShallClose() {
        for said in ["Cancel.", "Cancel it, please.", "Now I want to cancel the popup.", "Please close the pop-up.", "Never mind.", "No.", "I don't want this, cancel it."] { #expect(SpokenOrder.isCancel(said), "\(said)") }
        for said in ["Hunter two.", "Don't cancel it.", "Do not close the window", "Continue.", "Open Safari.", "Notebook closed seven"] { #expect(!SpokenOrder.isCancel(said), "\(said)") }
    }

    @Test(arguments: [
        "Write an email to Dana.", "Open the last mail from Dana.", "Click Send and close the window.", "Click the first link.", "Press A", "Scroll down until you see the price.",
        "Um, look at the mail.", "Yes.", "When are you opening Safari?", "Google when are you opening Safari?", "Search why did you stop", "Open Safari and look for flights.", "Stop the music.", "Delete all my mails.", "Öffne Safari.", "Typed letters look odd."
    ]) func leavesTheRestToTheAI(_ heard: String) { #expect(SpokenOrder(heard) == .ask(heard)) }
}
