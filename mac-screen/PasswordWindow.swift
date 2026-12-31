import AppKit

/// The window of macOS that asks for the password of this Mac, for example before an app is installed.
/// Only the person may answer it, so the AI stops and the phone shows them what to do.
enum PasswordWindow: Equatable {
    /// `takesText`: its password field has the keyboard. Some of these windows only have buttons.
    case closed, open(takesText: Bool)

    private static let programs: Set<String> = ["com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent"]

    static var now: PasswordWindow { look().state }

    private static func look() -> (state: PasswordWindow, pids: Set<pid_t>) {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var asking: Set<pid_t> = [], known: [pid_t: Bool] = [:]
        for entry in list {
            // These windows lie above all others. The size leaves out what is only a shadow or a helper.
            guard let layer = entry[kCGWindowLayer as String] as? Int, layer >= 0, (entry[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
                  let pid = (entry[kCGWindowOwnerPID as String] as? Int).map(pid_t.init), let box = entry[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: box), frame.width >= 150, frame.height >= 80 else { continue }
            let isOne = known[pid] ?? programs.contains(NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? "")
            known[pid] = isOne
            if isOne { asking.insert(pid) }
        }
        guard !asking.isEmpty else { return (.closed, []) }
        // macOS says which program keeps the keyboard to itself. Without this, a password could end up in another app.
        let keyboard = (CGSessionCopyCurrentDictionary() as? [String: Any])?["kCGSSessionSecureInputPID"] as? Int
        return (.open(takesText: keyboard.map { asking.contains(pid_t($0)) } ?? false), asking)
    }

    /// Presses the window's own Cancel button, whatever the language of the Mac calls it.
    static func cancel() -> Bool {
        for pid in look().pids {
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.5)
            var windows: CFTypeRef?
            AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windows)
            for window in windows as? [AXUIElement] ?? [] {
                var button: CFTypeRef?
                guard AXUIElementCopyAttributeValue(window, kAXCancelButtonAttribute as CFString, &button) == .success, let button, CFGetTypeID(button) == AXUIElementGetTypeID() else { continue }
                if AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString) == .success { return true }
            }
        }
        return false
    }

    /// What the window says, such as “Installer is trying to install new software.” Nobody should type a password without knowing what for.
    static var reason: String {
        var texts: [String] = [], left = 80
        func read(_ element: AXUIElement) {
            guard left > 0, texts.count < 6 else { return }
            left -= 1
            var role: CFTypeRef?, value: CFTypeRef?, inside: CFTypeRef?
            AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
            if role as? String == kAXStaticTextRole, AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value) == .success,
               let text = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty, !texts.contains(text) { texts.append(text) }
            AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &inside)
            for child in inside as? [AXUIElement] ?? [] { read(child) }
        }
        for pid in look().pids {
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.3)
            var windows: CFTypeRef?
            AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windows)
            for window in windows as? [AXUIElement] ?? [] { read(window) }
        }
        return String(texts.joined(separator: "\n").prefix(400))
    }
}
