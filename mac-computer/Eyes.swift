import AppKit
import ApplicationServices
import ScreenCaptureKit

/// What the AI sees: the open windows, and for one of them a picture and its buttons and fields.
/// Only the program of that window is asked, so a program that hangs does not hold up the others.
final class Eyes {
    /// One window as the window server knows it. The numbers are points on the desktop.
    struct Window {
        let number: CGWindowID, pid: pid_t, app: String, title: String, frame: CGRect, layer: Int, program: String
        var json: [String: Any] { ["window": Int(number), "pid": Int(pid), "app": app, "title": title, "bounds": Eyes.json(frame), "program": program] }
    }

    struct Item {
        /// `frame` is the visible part of `whole`, and `known` is the name that a later step compares.
        let ref: String, element: AXUIElement, role: String, name: String, known: String, value: String, frame: CGRect, whole: CGRect, isFocused: Bool, isSecret: Bool, isDisabled: Bool, isSelected: Bool, canPress: Bool
        var json: [String: Any] {
            var all: [String: Any] = ["ref": ref, "role": role, "bounds": Eyes.json(frame)]
            if !name.isEmpty { all["name"] = name }
            if !value.isEmpty { all["value"] = value }
            for (key, flag) in [("focused", isFocused), ("secret", isSecret), ("disabled", isDisabled), ("selected", isSelected), ("press", canPress)] where flag { all[key] = true }
            return all
        }
    }

    static let mostItems = 1500, longestText = 200, longestPassage = 2000
    private(set) var items: [String: Item] = [:]
    /// An element keeps its reference for as long as it exists, so the AI can plan several steps from one picture.
    private var known: [CFHashCode: [(element: AXUIElement, ref: String)]] = [:]
    private var knownWindow: CGWindowID = 0, lastRef = 0
    private var content: SCShareableContent?

    static func json(_ box: CGRect) -> [String: Any] { ["x": box.minX, "y": box.minY, "width": box.width, "height": box.height].mapValues { ($0 * 10).rounded() / 10 } }

    // MARK: Windows

    /// Everything on the screen that belongs to a program, from front to back. Menus and similar parts have a high layer.
    private func surfaces() -> [Window] {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return list.compactMap { entry in
            guard let number = entry[kCGWindowNumber as String] as? Int, let pid = entry[kCGWindowOwnerPID as String] as? Int, let layer = entry[kCGWindowLayer as String] as? Int,
                  let box = entry[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: box), (entry[kCGWindowAlpha as String] as? Double ?? 1) > 0.01 else { return nil }
            return Window(number: CGWindowID(number), pid: pid_t(pid), app: entry[kCGWindowOwnerName as String] as? String ?? "", title: entry[kCGWindowName as String] as? String ?? "",
                          frame: frame, layer: layer, program: "")
        }
    }

    /// The windows that a person would call windows, with the program that each one belongs to.
    func windows() -> [Window] {
        let all = surfaces().filter { 0 ... 8 ~= $0.layer && $0.frame.width >= 60 && $0.frame.height >= 40 }
        var attached: Set<CGWindowID> = []
        // Suggestions, dialogs and similar parts are windows too, but the one with the keyboard is the one they belong to.
        for own in Dictionary(grouping: all, by: \.pid).values where own.count > 1 {
            let app = AXUIElementCreateApplication(own[0].pid)
            AXUIElementSetMessagingTimeout(app, 0.3)
            guard let main = AX.element(app, kAXFocusedWindowAttribute).flatMap(AX.frame), let index = own.firstIndex(where: { Self.isSame($0.frame, main) }) else { continue }
            attached.formUnion(own[..<index].filter { $0.frame.intersects(main) }.map(\.number))
        }
        return all.filter { !attached.contains($0.number) }.map {
            Window(number: $0.number, pid: $0.pid, app: $0.app, title: $0.title, frame: $0.frame, layer: $0.layer, program: Self.program($0.pid))
        }
    }

    static func isSame(_ one: CGRect, _ two: CGRect) -> Bool { abs(one.minX - two.minX) < 3 && abs(one.minY - two.minY) < 3 && abs(one.width - two.width) < 3 && abs(one.height - two.height) < 3 }

    static func program(_ pid: pid_t) -> String {
        var path = [CChar](repeating: 0, count: 4096)
        return proc_pidpath(pid, &path, UInt32(path.count)) > 0 ? String(cString: path) : ""
    }

    func window(_ number: CGWindowID, _ pid: pid_t) -> Window? { surfaces().first { $0.number == number && $0.pid == pid } }

    /// The window together with what lies on it and belongs to it: open menus, suggestions and dialogs.
    func parts(of window: Window) -> [Window] {
        let all = surfaces().prefix { $0.number != window.number }, near = window.frame.insetBy(dx: -40, dy: -40)
        return [window] + all.filter { $0.pid == window.pid && $0.layer < 1000 && $0.frame.width >= 10 && $0.frame.height >= 10 && near.intersects($0.frame) }
    }

    // MARK: Picture

    /// Where a picture of the window lies on the desktop, and how big it is.
    struct Layout { let numbers: Set<CGWindowID>, area: CGRect, size: CGSize, display: CGDirectDisplayID }

    func layout(_ window: Window, longest: CGFloat = 1280) throws -> Layout {
        let parts = parts(of: window), middle = CGPoint(x: window.frame.midX, y: window.frame.midY)
        var display = CGMainDisplayID(), count: UInt32 = 0
        CGGetDisplaysWithPoint(middle, 1, &display, &count)
        let area = parts.reduce(window.frame) { $0.union($1.frame) }.intersection(CGDisplayBounds(display)).integral
        guard !parts.isEmpty, area.width >= 10, area.height >= 10 else { throw Trouble("This window is outside the screen.") }
        let mode = CGDisplayCopyDisplayMode(display), density = mode.map { CGFloat($0.pixelWidth) / CGFloat(max(1, $0.width)) } ?? 1
        let scale = min(density, longest / max(area.width, area.height))
        return Layout(numbers: Set(parts.map(\.number)), area: area, size: CGSize(width: (area.width * scale).rounded(), height: (area.height * scale).rounded()), display: display)
    }

    private func capture(_ window: Window, longest: CGFloat) async throws -> (image: CGImage, layout: Layout) {
        let layout = try layout(window, longest: longest)
        func found() -> [SCWindow] { content?.windows.filter { layout.numbers.contains($0.windowID) } ?? [] }
        // The list of windows takes the longest, so it is only read again when a window is new.
        if found().count < layout.numbers.count { content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true) }
        let shown = found()
        guard !shown.isEmpty, let display = content?.displays.first(where: { $0.displayID == layout.display }) else { throw Trouble("This window cannot be photographed.") }
        let settings = SCStreamConfiguration()
        settings.sourceRect = layout.area.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
        (settings.width, settings.height) = (Int(layout.size.width), Int(layout.size.height))
        settings.showsCursor = false
        settings.capturesAudio = false
        return (try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, including: shown), configuration: settings), layout)
    }

    /// The window as a JPEG in the size of its layout.
    func picture(_ window: Window) async throws -> (jpeg: Data, layout: Layout) {
        let shot: (image: CGImage, layout: Layout)
        do { shot = try await capture(window, longest: 1280) } catch let error as Trouble { throw error } catch {
            // The list was old after all.
            content = nil
            shot = try await capture(window, longest: 1280)
        }
        let data = NSMutableData()
        guard let writer = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { throw Trouble("The picture could not be made.") }
        CGImageDestinationAddImage(writer, shot.image, [kCGImageDestinationLossyCompressionQuality: 0.7] as CFDictionary)
        guard CGImageDestinationFinalize(writer) else { throw Trouble("The picture could not be made.") }
        return (data as Data, shot.layout)
    }

    /// Waits until the window stops changing: at least `least`, at most `most` seconds. A blinking cursor does not count.
    func calm(_ window: Window, least: Double, most: Double) async {
        let began = ContinuousClock.now
        var last: [UInt8]?, same = 0
        while true {
            let passed = Double((ContinuousClock.now - began).components.attoseconds) / 1e18 + Double((ContinuousClock.now - began).components.seconds)
            if passed >= most || passed >= least && same >= 2 { return }
            // A closed window has nothing left to wait for.
            guard let now = try? await capture(window, longest: 240).image, let pixels = Self.gray(now) else { return }
            let changed = last.map { $0.count == pixels.count ? zip($0, pixels).reduce(0) { $0 + (abs(Int($1.0) - Int($1.1)) > 20 ? 1 : 0) } : .max } ?? .max
            same = changed <= 6 ? same + 1 : 0
            last = pixels
            try? await Task.sleep(for: .milliseconds(35))
        }
    }

    private static func gray(_ image: CGImage) -> [UInt8]? {
        var pixels = [UInt8](repeating: 0, count: image.width * image.height)
        let isDrawn = pixels.withUnsafeMutableBytes { space -> Bool in
            guard let context = CGContext(data: space.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            return true
        }
        return isDrawn ? pixels : nil
    }

    // MARK: Buttons and fields

    /// The window as Accessibility knows it. There is no public link between the two, so the frame and the title decide.
    func element(of window: Window) -> AXUIElement? {
        HiddenPages.show(window.pid)
        let app = AXUIElementCreateApplication(window.pid)
        AXUIElementSetMessagingTimeout(app, 1)
        // A dialog that hangs on a window is not in the list of windows, but it has the keyboard.
        let current = [AX.element(app, kAXFocusedWindowAttribute), AX.element(app, kAXFocusedUIElementAttribute).flatMap { AX.element($0, kAXTopLevelUIElementAttribute) }].compactMap { $0 }
        let all = ((AX.value(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []) + current
        func off(_ element: AXUIElement) -> CGFloat {
            guard let frame = AX.frame(element) else { return .infinity }
            return abs(frame.minX - window.frame.minX) + abs(frame.minY - window.frame.minY) + abs(frame.width - window.frame.width) + abs(frame.height - window.frame.height) + (window.title.isEmpty || AX.text(element, kAXTitleAttribute) == window.title ? 0 : 1)
        }
        guard let best = all.min(by: { off($0) < off($1) }), off(best) < 12 else { return nil }
        return best
    }

    /// Whether the page in this window has loaded. Windows without a page are always ready.
    func isLoaded(_ window: Window) -> Bool {
        guard let root = element(of: window) else { return true }
        var queue = [root], seen = 0
        while !queue.isEmpty, seen < 60 {
            let next = queue.removeFirst()
            seen += 1
            if AX.text(next, kAXRoleAttribute) == "AXWebArea" { return (AX.value(next, "AXLoaded") as? Bool) ?? true }
            queue += (AX.value(next, kAXChildrenAttribute) as? [AXUIElement] ?? []).prefix(20)
        }
        return true
    }

    private static let asked = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute,
                                kAXFocusedAttribute, kAXSelectedAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute, kAXChildrenAttribute, kAXVisibleRowsAttribute]
    private static let pressed: Set<String> = ["AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXMenuBarItem", "AXDisclosureTriangle", "AXTextField", "AXTextArea", "AXComboBox",
                                               "AXSlider", "AXIncrementor", "AXColorWell", "AXTabButton", "AXSwitch", "AXRow", "AXCell"]
    private static let cutting: Set<String> = ["AXWindow", "AXSheet", "AXScrollArea", "AXWebArea"]
    private static let written: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]

    private func reference(_ element: AXUIElement) -> String {
        let hash = CFHash(element)
        if let old = known[hash]?.first(where: { CFEqual($0.element, element) }) { return old.ref }
        lastRef += 1
        known[hash, default: []].append((element, "@e\(lastRef)"))
        return "@e\(lastRef)"
    }

    /// Everything visible in the window, in reading order. Parts outside the visible area are not asked at all.
    func elements(_ window: Window) -> [Item]? {
        guard let root = element(of: window) else { items = [:]; return nil }
        if window.number != knownWindow || lastRef > 20_000 { (known, knownWindow) = ([:], window.number) }
        // What lies on the window comes first in the list, because it is what the next step is about.
        let parts = parts(of: window).dropFirst().compactMap { part in element(of: part).map { (element: $0, clip: part.frame, depth: 0) } }
        var all: [Item] = [], seen: Set<String> = [], waiting: [(element: AXUIElement, clip: CGRect, depth: Int)] = [(root, window.frame, 0)] + parts
        let end = ContinuousClock.now + .milliseconds(1500), focus = AX.element(AXUIElementCreateApplication(window.pid), kAXFocusedUIElementAttribute)
        while all.count < Self.mostItems, ContinuousClock.now < end, let (element, clip, depth) = waiting.popLast() {
            AXUIElementSetMessagingTimeout(element, 0.4)
            var raw: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(element, Self.asked as CFArray, [], &raw) == .success, let values = raw as? [AnyObject], values.count == Self.asked.count else { continue }
            func text(_ index: Int) -> String { AX.short(values[index], Self.longestText) }
            func flag(_ index: Int) -> Bool { (values[index] as? Bool) == true }
            let role = text(0), subrole = text(1), frame = AX.frame(values[5], values[6])
            // A menu or a dialog may reach over the edge of its window.
            let clip = role == kAXMenuRole || role == kAXSheetRole ? CGRect.infinite : clip
            // Containers without a size can still hold something visible.
            let visible = frame.map { $0.width > 0 && $0.height > 0 ? $0.intersection(clip) : clip } ?? clip
            guard !visible.isNull, visible.width >= 1, visible.height >= 1 || depth == 0 else { continue }
            if let frame, frame.width > 0, frame.height > 0 {
                let isSecret = subrole == kAXSecureTextFieldSubrole, title = text(2), about = text(3), hint = text(11), value = isSecret ? "" : AX.short(values[4], role == "AXTextArea" ? Self.longestPassage : Self.longestText)
                let known = title.isEmpty ? about : title, name = known.isEmpty ? role == "AXStaticText" ? value : hint.isEmpty ? text(10) : hint : known
                let isCurrent = focus.map { CFEqual($0, element) } ?? (flag(8) && Self.written.contains(role))
                let ref = reference(element)
                guard seen.insert(ref).inserted else { continue }
                all.append(Item(ref: ref, element: element, role: Self.kind(role, subrole), name: name, known: known, value: role == "AXStaticText" ? "" : value, frame: visible, whole: frame, isFocused: isCurrent, isSecret: isSecret,
                                isDisabled: (values[7] as? Bool) == false && Self.pressed.contains(role), isSelected: flag(9), canPress: Self.pressed.contains(role)))
            }
            guard depth < 60 else { continue }
            let rows = values[13] as? [AXUIElement], children = rows.map { $0.isEmpty ? nil : $0 } ?? values[12] as? [AXUIElement]
            // On web pages, parts often lie outside the box around them. Only what scrolls really cuts them off.
            let inside = Self.cutting.contains(role) ? visible : clip
            waiting += (children ?? []).prefix(400).reversed().map { ($0, inside, depth + 1) }
        }
        items = Dictionary(all.map { ($0.ref, $0) }) { first, _ in first }
        return all
    }

    /// The round window buttons only have a role. Everything else goes by its own.
    private static func kind(_ role: String, _ subrole: String) -> String {
        switch subrole {
        case kAXCloseButtonSubrole: "close"
        case kAXMinimizeButtonSubrole: "minimise"
        case kAXFullScreenButtonSubrole, kAXZoomButtonSubrole: "fullscreen"
        case kAXSearchFieldSubrole: "searchfield"
        case "AXTabButton": "tab"
        case "AXSwitch": "switch"
        default: role.replacingOccurrences(of: "AX", with: "", options: .anchored).lowercased()
        }
    }
}

struct Trouble: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

/// Short ways to read from Accessibility.
enum AX {
    static func value(_ element: AXUIElement, _ name: String) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }
    static func text(_ element: AXUIElement, _ name: String) -> String { value(element, name) as? String ?? "" }
    static func element(_ parent: AXUIElement, _ name: String) -> AXUIElement? {
        guard let value = value(parent, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }
    static func name(_ element: AXUIElement) -> String {
        let title = value(element, kAXTitleAttribute).map { short($0, Eyes.longestText) } ?? ""
        return title.isEmpty ? value(element, kAXDescriptionAttribute).map { short($0, Eyes.longestText) } ?? "" : title
    }
    static func frame(_ element: AXUIElement) -> CGRect? { frame(value(element, kAXPositionAttribute), value(element, kAXSizeAttribute)) }
    static func frame(_ place: AnyObject?, _ size: AnyObject?) -> CGRect? {
        guard let place, let size, CFGetTypeID(place) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero, extent = CGSize.zero
        guard AXValueGetValue(place as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
        return CGRect(origin: origin, size: extent)
    }
    /// Text and numbers as one line. Anything else counts as nothing.
    static func short(_ value: AnyObject, _ length: Int) -> String {
        let text = value as? String ?? (value as? NSAttributedString)?.string ?? (CFGetTypeID(value) == AXValueGetTypeID() ? nil : (value as? NSNumber)?.stringValue) ?? ""
        return String(text.prefix(length * 2)).split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(length).description
    }
}
