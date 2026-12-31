import AppKit
import ApplicationServices

/// Chrome, and apps that are built from it, only show what is on their pages after another program asked for it once.
/// Without that, nobody finds a button there by its name. Both Mac apps use this file.
enum HiddenPages {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var known: Set<pid_t> = []

    /// Does nothing for all other apps, and only something the first time.
    static func show(_ pid: pid_t) {
        guard lock.withLock({ known.insert(pid).inserted }), let folder = NSRunningApplication(processIdentifier: pid)?.bundleURL?.appending(path: "Contents/Frameworks"),
              let parts = try? FileManager.default.contentsOfDirectory(atPath: folder.path), parts.contains(where: { $0.hasSuffix(" Framework.framework") }) else { return }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.4)
        // Both have a name of their own for this, and each ignores the other one.
        AXUIElementSetAttributeValue(app, (parts.contains("Electron Framework.framework") ? "AXManualAccessibility" : "AXEnhancedUserInterface") as CFString, kCFBooleanTrue)
        // It takes a moment to put the list together.
        usleep(500_000)
    }
}
