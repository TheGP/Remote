import AppKit
import ApplicationServices

/// Finds a button or an app by the name that a person says, so short spoken orders need no AI.
/// Anything unclear finds nothing. The phone then asks the AI instead.
enum Named {
    /// Small words, signs and capitals never decide. "the Send button" and "Send…" are both "send".
    static func plain(_ text: String) -> String {
        var words = text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil).lowercased()
            .split { !$0.isLetter && !$0.isNumber }.map(String.init)
        if words.count > 1, words.first == "the" { words.removeFirst() }
        if words.count > 1, let last = words.last, ["button", "link", "tab", "menu", "icon", "checkbox", "field", "app"].contains(last) { words.removeLast() }
        return words.joined(separator: " ")
    }

    /// Speech writes "text edit" for TextEdit, so spaces do not count either.
    private static func joined(_ text: String) -> String { plain(text).filter { $0 != " " } }

    // MARK: Buttons

    private struct Match { let element: AXUIElement, frame: CGRect }
    private static let pressable: Set<String> = [
        "AXButton", "AXLink", "AXMenuItem", "AXMenuBarItem", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle",
        "AXTextField", "AXTextArea", "AXComboBox", "AXTab", "AXDockItem", "AXSwitch", "AXRow", "AXCell"
    ]
    private static let attributes = [
        kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXPlaceholderValueAttribute
    ] as CFArray

    /// The middle of the only thing with this name in the front app. The place is in the Mac's own points.
    /// After a step that opened something, it may take a moment to appear.
    static func place(of name: String, in display: CGRect, patience: Double) -> CGPoint? {
        var found: CGPoint?
        wait(patience) { found = place(of: name, in: display); return found != nil }
        return found
    }

    private static func place(of name: String, in display: CGRect) -> CGPoint? {
        let wanted = joined(name)
        guard !wanted.isEmpty, let app = NSWorkspace.shared.frontmostApplication else { return nil }
        HiddenPages.show(app.processIdentifier)
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.4)
        var search = Search(wanted: wanted, until: Date(timeIntervalSinceNow: 1.2))
        // An open menu is in front of everything else.
        if let bar = element(root, kAXMenuBarAttribute) { search.walk(bar, within: display, owner: nil, depth: 0) }
        if let window = element(root, kAXFocusedWindowAttribute) ?? element(root, kAXMainWindowAttribute) {
            search.walk(window, within: display, owner: nil, depth: 0)
        }
        guard search.isComplete, search.matches.count == 1, let match = search.matches.first else { return nil }
        let place = CGPoint(x: match.frame.midX, y: match.frame.midY)
        return isInFront(match.element, at: place) ? place : nil
    }

    private struct Search {
        let wanted: String, until: Date
        var matches: [Match] = [], seen = 0, isComplete = true

        mutating func walk(_ element: AXUIElement, within space: CGRect, owner: Match?, depth: Int) {
            seen += 1
            guard depth < 60, seen < 6000, Date() < until else { isComplete = false; return }
            var found: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(element, attributes, [], &found) == .success, let values = found as? [AnyObject], values.count == 7 else { return }
            let role = values[0] as? String ?? ""
            var place = CGPoint.zero, size = CGSize.zero, frame: CGRect?
            if CFGetTypeID(values[3]) == AXValueGetTypeID(), CFGetTypeID(values[4]) == AXValueGetTypeID(),
               AXValueGetValue(values[3] as! AXValue, .cgPoint, &place), AXValueGetValue(values[4] as! AXValue, .cgSize, &size) {
                frame = CGRect(origin: place, size: size).intersection(space)
            }
            var space = space, owner = owner
            // A closed menu has no size, and a scrolled list hides what is outside of it.
            if ["AXMenu", "AXScrollArea", "AXWindow", "AXSheet"].contains(role) {
                guard let frame, frame.width > 1, frame.height > 1 else { return }
                space = frame
            }
            if let frame, !frame.isNull, frame.width > 1, frame.height > 1, values[5] as? Bool != false {
                let isPressable = pressable.contains(role)
                if isPressable { owner = Match(element: element, frame: frame) }
                if isPressable || role == "AXStaticText" || role == "AXImage" {
                    var names = [values[1], values[2], values[6]].compactMap { $0 as? String }
                    if role == "AXStaticText", let text = Named.value(element, kAXValueAttribute) as? String, text.count < 200 { names.append(text) }
                    if names.contains(where: { joined($0) == wanted }) { add(owner ?? Match(element: element, frame: frame)) }
                }
            }
            for child in Named.value(element, role == "AXTable" || role == "AXOutline" ? kAXVisibleRowsAttribute : kAXChildrenAttribute) as? [AXUIElement] ?? [] {
                walk(child, within: space, owner: owner, depth: depth + 1)
            }
        }

        private mutating func add(_ match: Match) {
            // A button and the words on it are the same thing.
            guard !matches.contains(where: { CFEqual($0.element, match.element) || $0.frame.contains(match.frame) || match.frame.contains($0.frame) }) else { return }
            matches.append(match)
        }
    }

    /// Something else could cover it, such as another app's window or a dialog.
    private static func isInFront(_ wanted: AXUIElement, at place: CGPoint) -> Bool {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(place.x), Float(place.y), &hit) == .success, let hit else { return false }
        return isInside(hit, wanted) || isInside(wanted, hit)
    }

    private static func isInside(_ inner: AXUIElement, _ outer: AXUIElement) -> Bool {
        var next: AXUIElement? = inner
        for _ in 0 ..< 8 {
            guard let now = next else { return false }
            if CFEqual(now, outer) { return true }
            next = element(now, kAXParentAttribute)
        }
        return false
    }

    private static func value(_ element: AXUIElement, _ name: String) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }

    private static func element(_ parent: AXUIElement, _ name: String) -> AXUIElement? {
        guard let value = value(parent, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    // MARK: Apps

    /// "chrome" is enough for Google Chrome, as long as only one app fits.
    static func app(_ name: String, among apps: [String: URL] = installed()) -> URL? {
        let wanted = plain(name)
        guard !wanted.isEmpty else { return nil }
        if let exact = apps[wanted] { return exact }
        let same = Set(apps.filter { joined($0.key) == joined(name) }.values)
        if same.count == 1 { return same.first }
        let words = Set(wanted.split(separator: " "))
        let close = apps.filter { words.isSubset(of: Set($0.key.split(separator: " "))) }
        return close.count == 1 ? close.first?.value : nil
    }

    static func installed() -> [String: URL] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let folders = [home.appending(path: "Applications"), URL(filePath: "/Applications"), URL(filePath: "/Applications/Utilities"), URL(filePath: "/System/Applications"),
                       URL(filePath: "/System/Applications/Utilities"), URL(filePath: "/System/Cryptexes/App/System/Applications"), URL(filePath: "/System/Library/CoreServices/Finder.app")]
        var apps: [String: URL] = [:]
        for folder in folders {
            let found = folder.pathExtension == "app" ? [folder] : (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
            for app in found where app.pathExtension == "app" {
                // A Mac in another language shows another name than the file has.
                for name in [app.deletingPathExtension().lastPathComponent, FileManager.default.displayName(atPath: app.path).replacingOccurrences(of: ".app", with: "")] where apps[plain(name)] == nil {
                    apps[plain(name)] = app
                }
            }
        }
        return apps
    }

    static func open(_ name: String, done: @escaping @Sendable (Bool) -> Void) {
        guard let app = app(name) else { done(false); return }
        NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration()) { app, error in
            guard let app, error == nil else { done(false); return }
            // The next step is meant for this app, so it has to be in front first.
            DispatchQueue.global(qos: .userInitiated).async { wait(1.5) { app.isActive }; done(true) }
        }
    }

    /// Looks often, because most things are ready much earlier.
    private static func wait(_ longest: Double, until isReady: () -> Bool) {
        let end = Date(timeIntervalSinceNow: longest)
        while !isReady(), Date() < end { usleep(60_000) }
    }

    // MARK: Pages

    private static let browsers: Set<String> = [
        "com.apple.Safari", "com.apple.SafariTechnologyPreview", "com.google.Chrome", "com.microsoft.edgemac", "org.mozilla.firefox", "company.thebrowser.Browser",
        "com.brave.Browser", "com.vivaldi.Vivaldi", "com.operasoftware.Opera"
    ]

    /// The browser in front. Programs that bring a browser for their own work keep it outside of the usual folders, and nobody may open pages there.
    private static func browser() -> NSRunningApplication? {
        guard let app = NSWorkspace.shared.frontmostApplication, browsers.contains(app.bundleIdentifier ?? ""), let path = app.bundleURL?.path else { return nil }
        let own = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Applications/").path
        return ["/Applications/", "/System/", own].contains(where: path.hasPrefix) ? app : nil
    }

    /// The site in the browser in front, such as "www.google.com". It is empty for a page without an address, and nil if no browser is in front.
    static func site() -> String? { browser().map { page($0)?.address?.host() ?? "" } }

    private static func page(_ app: NSRunningApplication) -> (address: URL?, isLoaded: Bool)? {
        HiddenPages.show(app.processIdentifier)
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.4)
        guard let window = element(root, kAXFocusedWindowAttribute) ?? element(root, kAXMainWindowAttribute) else { return nil }
        var next = [window], seen = 0
        while !next.isEmpty, seen < 80 {
            let now = next.removeFirst()
            seen += 1
            if value(now, kAXRoleAttribute) as? String == "AXWebArea" { return (value(now, "AXURL") as? URL, value(now, "AXLoaded") as? Bool ?? true) }
            next += (value(now, kAXChildrenAttribute) as? [AXUIElement] ?? []).prefix(20)
        }
        return nil
    }

    /// Opens a web page and waits until it is there, so that the next step does not land on the old one.
    static func go(to address: String, done: @escaping @Sendable (Bool) -> Void) {
        guard let address = URL(string: address), ["http", "https"].contains(address.scheme?.lowercased()), address.host()?.isEmpty == false,
              let program = browser()?.bundleURL ?? NSWorkspace.shared.urlForApplication(toOpen: address) else { done(false); return }
        let old = browser().flatMap(page)?.address
        NSWorkspace.shared.open([address], withApplicationAt: program, configuration: NSWorkspace.OpenConfiguration()) { app, error in
            guard let app, error == nil else { done(false); return }
            DispatchQueue.global(qos: .userInitiated).async {
                let began = Date()
                wait(5) {
                    // A browser that shows no page is asking something first. The next look tells what.
                    guard app.isActive, let page = page(app) else { return Date().timeIntervalSince(began) > 2 }
                    guard page.isLoaded, let new = page.address else { return false }
                    // The same address again looks just like the page that was there before.
                    return new != old || Date().timeIntervalSince(began) > 1
                }
                done(true)
            }
        }
    }
}
