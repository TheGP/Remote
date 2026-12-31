import AppKit
import ApplicationServices
import Carbon.HIToolbox

/// Clicks, types and scrolls in the window that the AI looked at, and nowhere else.
/// Right before each step it asks macOS what is really there, because the person may use the Mac at the same time.
final class Hand {
    private let eyes: Eyes
    private let source = CGEventSource(stateID: .combinedSessionState)

    init(_ eyes: Eyes) { self.eyes = eyes }

    static func number(_ value: Any?) -> Double? { (value as? NSNumber).map(\.doubleValue).flatMap { $0.isFinite ? $0 : nil } }

    func act(_ request: [String: Any], in window: Eyes.Window) throws {
        switch request["action"] as? String {
        case "click": try click(request, window)
        case "scroll":
            let place = try place(request, window), most = 4000.0
            let down = max(-most, min(most, Self.number(request["down"]) ?? 0)), right = max(-most, min(most, Self.number(request["right"]) ?? 0))
            try reach(place, window)
            pointer(.mouseMoved, place)
            // Several small steps, because some programs ignore a single big one.
            for _ in 0 ..< 8 {
                let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: Int32(-down / 8), wheel2: Int32(-right / 8), wheel3: 0)
                event?.location = place
                event?.post(tap: .cghidEventTap)
                usleep(8000)
            }
        case "focus": try focus(try item(request), window)
        case "select":
            let item = try item(request)
            try focus(item, window)
            try select(request["text"] as? String ?? "", in: item.element)
        case "type":
            guard let text = request["text"] as? String else { throw Trouble("The text is missing.") }
            try front(window)
            try refuseSecrets(window)
            if request["replace"] as? Bool == true { try press("cmd+a", 1); usleep(30_000) }
            type(text)
        case "keys":
            try front(window)
            try press(request["keys"] as? String ?? "", max(1, min(200, Int(Self.number(request["times"]) ?? 1))))
        default: throw Trouble("Unknown step.")
        }
    }

    // MARK: Pointer

    private func item(_ request: [String: Any]) throws -> Eyes.Item {
        guard let ref = request["ref"] as? String, let item = eyes.items[ref] else { throw Trouble("This element is gone. Look again.") }
        return item
    }

    private func place(_ request: [String: Any], _ window: Eyes.Window) throws -> CGPoint {
        if request["ref"] == nil, let x = Self.number(request["x"]), let y = Self.number(request["y"]) { return CGPoint(x: x, y: y) }
        let item = try item(request)
        guard let now = AX.frame(item.element) else { throw Trouble("This element is gone. Look again.") }
        // It can have moved a little since the look, but it has to be the same thing.
        guard AX.name(item.element) == item.known else { throw Trouble("This element changed in the meantime. Look again.") }
        let place = CGPoint(x: item.frame.midX + now.minX - item.whole.minX, y: item.frame.midY + now.minY - item.whole.minY)
        guard now.contains(place) else { throw Trouble("This element moved in the meantime. Look again.") }
        return place
    }

    private func click(_ request: [String: Any], _ window: Eyes.Window) throws {
        let place = try place(request, window), isRight = request["button"] as? String == "right", count = max(1, min(3, Int(Self.number(request["count"]) ?? 1)))
        do { try reach(place, window) } catch {
            // Something covers it. A button can still be pressed without the pointer.
            guard count == 1, request["ref"] != nil, AXUIElementPerformAction(try item(request).element, (isRight ? kAXShowMenuAction : kAXPressAction) as CFString) == .success else { throw error }
            return
        }
        pointer(.mouseMoved, place)
        usleep(15_000)
        for click in 1 ... count {
            for type in isRight ? [CGEventType.rightMouseDown, .rightMouseUp] : [.leftMouseDown, .leftMouseUp] {
                pointer(type, place, isRight, click)
                usleep(15_000)
            }
        }
    }

    private func pointer(_ type: CGEventType, _ place: CGPoint, _ isRight: Bool = false, _ clicks: Int = 1) {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: place, mouseButton: isRight ? .right : .left) else { return }
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
        event.flags = []
        event.post(tap: .cghidEventTap)
    }

    /// Makes sure that the point belongs to this window. If another window is in the way, this one comes to the front first.
    private func reach(_ place: CGPoint, _ window: Eyes.Window) throws {
        guard let problem = obstacle(place, window) else { return }
        do { try front(window, always: true) } catch { throw Trouble(problem) }
        usleep(120_000)
        if let problem = obstacle(place, window) { throw Trouble(problem) }
    }

    /// Only macOS knows what a click would hit: a notification, for example, lays an invisible window over the whole screen.
    private func obstacle(_ place: CGPoint, _ window: Eyes.Window) -> String? {
        let everything = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(everything, 1)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(everything, Float(place.x), Float(place.y), &hit) == .success, let hit else { return "macOS does not say what is at this place." }
        var next: AXUIElement? = hit
        for _ in 0 ..< 60 {
            guard let now = next else { break }
            let role = AX.text(now, kAXRoleAttribute)
            if role == kAXWindowRole || role == kAXMenuRole {
                var owner = pid_t()
                AXUIElementGetPid(now, &owner)
                guard owner == window.pid else { return "“\(NSRunningApplication(processIdentifier: owner)?.localizedName ?? "Another program")” covers this place." }
                // Its open menus, suggestions and dialogs lie on the window and count as a part of it.
                guard role == kAXWindowRole else { return nil }
                guard let frame = AX.frame(now), let current = eyes.window(window.number, window.pid), eyes.parts(of: current).contains(where: { Eyes.isSame($0.frame, frame) }) else {
                    return "Another window of this app is there now."
                }
                return nil
            }
            next = AX.element(now, kAXWindowAttribute) ?? AX.element(now, kAXParentAttribute)
        }
        return "Something else covers this place."
    }

    // MARK: Keyboard

    private func focused(_ window: Eyes.Window) -> AXUIElement? {
        let app = AXUIElementCreateApplication(window.pid)
        AXUIElementSetMessagingTimeout(app, 1)
        return AX.element(app, kAXFocusedUIElementAttribute)
    }

    private func focus(_ item: Eyes.Item, _ window: Eyes.Window) throws {
        guard !item.isSecret else { throw Trouble("This is a password field.") }
        try front(window)
        if focused(window).map({ CFEqual($0, item.element) }) == true { return }
        AXUIElementSetAttributeValue(item.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        usleep(20_000)
        if focused(window).map({ CFEqual($0, item.element) }) != true { try click(["ref": item.ref], window); usleep(60_000) }
    }

    /// Selects a passage in a text field, as if the person had dragged over it.
    private func select(_ passage: String, in field: AXUIElement) throws {
        guard let text = AX.value(field, kAXValueAttribute) as? String else { throw Trouble("The text of this field cannot be read. Select it with the keyboard.") }
        let all = text as NSString
        var found = all.range(of: passage)
        if found.location == NSNotFound { found = all.range(of: passage, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive]) }
        guard !passage.isEmpty, found.location != NSNotFound else { throw Trouble("This text is not in the field. Copy it exactly.") }
        var range = CFRange(location: found.location, length: found.length)
        guard let value = AXValueCreate(.cfRange, &range), AXUIElementSetAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, value) == .success else { throw Trouble("This field does not let itself be selected this way. Select it with the keyboard.") }
    }

    private func refuseSecrets(_ window: Eyes.Window) throws {
        if let field = focused(window), AX.text(field, kAXSubroleAttribute) == kAXSecureTextFieldSubrole { throw Trouble("This is a password field. Ask the person to fill it in on the phone.") }
    }

    /// Keys always go to the program in front, so it has to be this window.
    private func front(_ window: Eyes.Window, always: Bool = false) throws {
        let app = AXUIElementCreateApplication(window.pid)
        AXUIElementSetMessagingTimeout(app, 1)
        func isFront() -> Bool {
            guard (AX.value(app, kAXFrontmostAttribute) as? Bool) == true else { return false }
            guard let chosen = AX.element(app, kAXFocusedWindowAttribute), let frame = AX.frame(chosen), let wanted = eyes.window(window.number, window.pid)?.frame else { return true }
            // A sheet or a dialog of this window counts as the window.
            return frame.equalTo(wanted) || wanted.insetBy(dx: -4, dy: -4).contains(frame)
        }
        if !always, isFront() { return }
        if let element = eyes.element(of: window) {
            AXUIElementPerformAction(element, kAXRaiseAction as CFString)
            AXUIElementSetAttributeValue(element, kAXMainAttribute as CFString, kCFBooleanTrue)
        }
        AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        for _ in 0 ..< 25 {
            if isFront() { return }
            usleep(20_000)
        }
        throw Trouble("“\(window.app)” could not come to the front.")
    }

    private static let special: [String: Int] = ["return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "space": kVK_Space, "delete": kVK_Delete, "backspace": kVK_Delete, "del": kVK_ForwardDelete, "forwarddelete": kVK_ForwardDelete,
        "escape": kVK_Escape, "esc": kVK_Escape, "left": kVK_LeftArrow, "right": kVK_RightArrow, "up": kVK_UpArrow, "down": kVK_DownArrow, "home": kVK_Home, "end": kVK_End, "pageup": kVK_PageUp, "pagedown": kVK_PageDown,
        "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3, "f4": kVK_F4, "f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9, "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12]
    private static let modifiers: [String: CGEventFlags] = ["cmd": .maskCommand, "command": .maskCommand, "ctrl": .maskControl, "control": .maskControl, "alt": .maskAlternate, "option": .maskAlternate, "shift": .maskShift]

    /// Where a letter lies depends on the keyboard layout of this Mac.
    private static func code(of letter: String) -> Int? {
        DispatchQueue.main.sync {
            guard let input = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(), let raw = TISGetInputSourceProperty(input, kTISPropertyUnicodeKeyLayoutData) else { return nil }
            let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
            return data.withUnsafeBytes { bytes in
                guard let layout = bytes.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else { return nil }
                return (0 ..< 127).first { code in
                    var dead: UInt32 = 0, count = 0, units = [UniChar](repeating: 0, count: 4)
                    return UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDown), 0, UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysBit), &dead, 4, &count, &units) == noErr
                        && String(utf16CodeUnits: units, count: count) == letter
                }
            }
        }
    }

    private func press(_ keys: String, _ times: Int) throws {
        let parts = keys.split(separator: "+").map(String.init)
        var flags: CGEventFlags = []
        for part in parts.dropLast() {
            guard let flag = Self.modifiers[part] else { throw Trouble("“\(part)” is not a key to hold.") }
            flags.insert(flag)
        }
        guard let last = parts.last, let code = Self.special[last] ?? Self.code(of: last) else { throw Trouble("This Mac has no key “\(parts.last ?? "")”.") }
        for _ in 0 ..< times {
            for isDown in [true, false] {
                let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: isDown)
                event?.flags = flags
                event?.post(tap: .cghidEventTap)
                usleep(4000)
            }
        }
    }

    /// Text goes in as characters, so it does not depend on the Mac's keyboard layout.
    private func type(_ text: String) {
        for (line, part) in text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n").split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if line > 0 { try? press("return", 1) }
            var units = Array(part.utf16)[...]
            while !units.isEmpty {
                var count = min(16, units.count)
                if count < units.count, UTF16.isLeadSurrogate(units[units.startIndex + count - 1]) { count -= 1 }
                let some = Array(units.prefix(count))
                for isDown in [true, false] {
                    let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: isDown)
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
