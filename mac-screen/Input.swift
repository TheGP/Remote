import AppKit
import CoreGraphics

/// Moves the pointer, clicks, scrolls and types as the person on the phone asks.
final class Input {
    private let source = CGEventSource(stateID: .combinedSessionState)
    private var held: Set<String> = []
    private var keys: Set<CGKeyCode> = []

    static var isAllowed: Bool { AXIsProcessTrusted() }
    static func ask() { AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) }

    func handle(_ message: [String: Any], in display: CGRect) {
        func number(_ key: String) -> Double? { (message[key] as? NSNumber)?.doubleValue }
        var place: CGPoint {
            guard let x = number("x"), let y = number("y"), x.isFinite, y.isFinite else { return CGEvent(source: nil)?.location ?? .zero }
            return CGPoint(x: display.minX + min(max(x, 0), display.width - 1), y: display.minY + min(max(y, 0), display.height - 1))
        }
        let flags = CGEventFlags(rawValue: (message["flags"] as? NSNumber)?.uint64Value ?? 0)
        switch message["type"] as? String {
        case "move": pointer(held.contains("left") ? .leftMouseDragged : held.contains("right") ? .rightMouseDragged : .mouseMoved, place, flags)
        case "button":
            let right = message["button"] as? String == "right", down = message["down"] as? Bool == true
            if down { held.insert(right ? "right" : "left") } else { held.remove(right ? "right" : "left") }
            pointer(right ? (down ? .rightMouseDown : .rightMouseUp) : (down ? .leftMouseDown : .leftMouseUp), place, flags,
                    clicks: min(3, max(1, Int(number("clicks") ?? 1))), right: right)
        case "scroll":
            let limit = 4000.0
            let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                wheel1: Int32(max(-limit, min(limit, number("dy") ?? 0))), wheel2: Int32(max(-limit, min(limit, number("dx") ?? 0))), wheel3: 0)
            event?.location = place
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
        case "key":
            guard let code = (message["code"] as? NSNumber)?.intValue, 0 ..< 128 ~= code else { return }
            let down = message["down"] as? Bool == true
            if down { keys.insert(CGKeyCode(code)) } else { keys.remove(CGKeyCode(code)) }
            key(CGKeyCode(code), down, flags)
        case "text": type(String((message["text"] as? String ?? "").prefix(20_000)))
        default: break
        }
    }

    /// Nothing may stay pressed when the phone goes away.
    func releaseAll(in display: CGRect) {
        for button in held { handle(["type": "button", "button": button, "down": false], in: display) }
        for code in keys { key(code, false, []) }
        keys = []
    }

    private func pointer(_ type: CGEventType, _ place: CGPoint, _ flags: CGEventFlags, clicks: Int = 1, right: Bool = false) {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: place, mouseButton: right ? .right : .left) else { return }
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
        event.flags = flags
        event.post(tap: .cghidEventTap)
    }

    private func key(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags) {
        let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
        event?.flags = flags
        event?.post(tap: .cghidEventTap)
    }

    /// A line of text and the return key.
    func enter(_ text: String) {
        type(text)
        key(36, true, [])
        key(36, false, [])
    }

    func escape() { for isDown in [true, false] { key(53, isDown, []) } }

    /// Text goes in as characters, so it does not depend on the Mac's keyboard layout.
    private func type(_ text: String) {
        for (line, part) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if line > 0 { key(36, true, []); key(36, false, []) }
            var units = Array(part.utf16)[...]
            while !units.isEmpty {
                var count = min(16, units.count)
                if count < units.count, UTF16.isLeadSurrogate(units[units.startIndex + count - 1]) { count -= 1 }
                let some = Array(units.prefix(count))
                for down in [true, false] {
                    let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
                    event?.flags = []
                    event?.keyboardSetUnicodeString(stringLength: some.count, unicodeString: some)
                    event?.post(tap: .cghidEventTap)
                }
                units = units.dropFirst(count)
                usleep(2000)
            }
        }
    }
}
