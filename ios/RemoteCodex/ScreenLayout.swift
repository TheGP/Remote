import UIKit

/// Which part of the Mac's screen is visible, and where. Points on the Mac are in the Mac's own points.
struct ScreenGeometry: Equatable {
    static let mostZoom: CGFloat = 6

    var mac: CGSize { didSet { settle() } }
    var area: CGRect { didSet { settle() } }
    private(set) var zoom: CGFloat = 1
    /// The point of the Mac's screen in the middle of the area.
    private(set) var center: CGPoint

    init(mac: CGSize, area: CGRect = .zero) {
        (self.mac, self.area) = (mac, area)
        center = CGPoint(x: mac.width / 2, y: mac.height / 2)
    }

    static func fit(_ mac: CGSize, in area: CGSize) -> CGFloat {
        mac.width > 0 && mac.height > 0 ? min(area.width / mac.width, area.height / mac.height) : 1
    }

    /// Points on the phone for each point on the Mac.
    var scale: CGFloat { max(0.0001, Self.fit(mac, in: area.size) * zoom) }

    /// The part of the Mac's screen that fits in the area.
    var visible: CGRect {
        let width = area.width / scale, height = area.height / scale
        return CGRect(x: center.x - width / 2, y: center.y - height / 2, width: width, height: height)
            .intersection(CGRect(origin: .zero, size: mac))
    }

    func view(_ point: CGPoint) -> CGPoint {
        CGPoint(x: area.midX + (point.x - center.x) * scale, y: area.midY + (point.y - center.y) * scale)
    }

    func mac(_ point: CGPoint) -> CGPoint {
        clamp(CGPoint(x: center.x + (point.x - area.midX) / scale, y: center.y + (point.y - area.midY) / scale))
    }

    /// A finger's movement, in the Mac's points.
    func distance(_ move: CGPoint) -> CGPoint { CGPoint(x: move.x / scale, y: move.y / scale) }

    func clamp(_ point: CGPoint) -> CGPoint {
        CGPoint(x: min(max(point.x, 0), max(0, mac.width - 1)), y: min(max(point.y, 0), max(0, mac.height - 1)))
    }

    /// Zooms while the Mac's point under `anchor` stays where it is.
    mutating func zoom(to next: CGFloat, around anchor: CGPoint) {
        let offset = CGPoint(x: anchor.x - area.midX, y: anchor.y - area.midY)
        let before = distance(offset)
        let held = CGPoint(x: center.x + before.x, y: center.y + before.y)
        zoom = min(Self.mostZoom, max(1, next))
        let after = distance(offset)
        center = CGPoint(x: held.x - after.x, y: held.y - after.y)
        settle()
    }

    mutating func look(at point: CGPoint) { center = point; settle() }

    /// Moves the picture along with a finger.
    mutating func drag(by move: CGPoint) {
        let move = distance(move)
        look(at: CGPoint(x: center.x - move.x, y: center.y - move.y))
    }

    /// Keeps the pointer away from the edge of a magnified picture.
    mutating func follow(_ point: CGPoint) {
        guard zoom > 1 else { return }
        let inner = visible.insetBy(dx: visible.width * 0.18, dy: visible.height * 0.18)
        look(at: CGPoint(x: center.x + min(0, point.x - inner.minX) + max(0, point.x - inner.maxX),
                         y: center.y + min(0, point.y - inner.minY) + max(0, point.y - inner.maxY)))
    }

    /// The picture never leaves a gap that it could fill.
    private mutating func settle() {
        let width = area.width / scale, height = area.height / scale
        func hold(_ value: CGFloat, _ shown: CGFloat, _ whole: CGFloat) -> CGFloat {
            shown >= whole ? whole / 2 : min(max(value, shown / 2), whole - shown / 2)
        }
        let next = CGPoint(x: hold(center.x, width, mac.width), y: hold(center.y, height, mac.height))
        if next != center { center = next }
    }
}

/// Where the Mac's screen and its controls go, for every way to hold an iPhone Duo and any other iPhone or iPad.
struct ScreenLayout: Equatable {
    enum Position { case laptop, book, upright, sideways }

    var position: Position
    var screen: CGRect
    /// Buttons and connection details. Without a place for it, the bar floats over the picture.
    var bar: CGRect
    var isBarFloating = false
    var keyboard: CGRect?
    var pads: CGRect?

    static let barHeight: CGFloat = 40
    private static let leastKeyboard: CGFloat = 150, leastPads: CGFloat = 84

    /// In full screen on an upright phone everything lies on its side when that makes the picture clearly bigger, like a film.
    static func isTurned(_ mac: CGSize, in size: CGSize) -> Bool {
        ScreenGeometry.fit(mac, in: CGSize(width: size.height, height: size.width)) > ScreenGeometry.fit(mac, in: size) * 1.2
    }

    static func make(in bounds: CGRect, safe: UIEdgeInsets, fold: Fold?, mac: CGSize, showsKeyboard: Bool, isFull: Bool, hasStrip: Bool,
                     keyboardPlace: CGRect? = nil) -> ScreenLayout {
        let free = bounds.inset(by: safe), gap: CGFloat = 6
        let ratio = mac.height > 0 ? mac.width / mac.height : 1.6
        let isSideways = bounds.width > bounds.height

        if isFull {
            var layout = ScreenLayout(position: isSideways ? .sideways : .upright, screen: bounds, bar: floatingBar(free), isBarFloating: true)
            if showsKeyboard { layout.keyboard = floatingKeyboard(keyboardPlace, in: free) }
            return layout
        }

        func controls(in space: CGRect, _ position: Position, screen: CGRect, bar: CGRect) -> ScreenLayout {
            var layout = ScreenLayout(position: position, screen: screen, bar: bar)
            guard showsKeyboard else { layout.pads = space; return layout }
            // The pads get what the keyboard leaves, but always enough for a thumb.
            let height = min(space.height - gap - leastPads, max(min(space.height * 0.62, space.width * 0.62), leastKeyboard))
            layout.keyboard = CGRect(x: space.minX, y: space.minY, width: space.width, height: height)
            layout.pads = CGRect(x: space.minX, y: space.minY + height + gap, width: space.width, height: space.height - height - gap)
            return layout
        }

        if let fold, fold.axis == .horizontal {
            let bar = CGRect(x: free.minX, y: bounds.minY + fold.start - barHeight, width: free.width, height: barHeight)
            let screen = CGRect(x: free.minX, y: free.minY, width: free.width, height: max(0, bar.minY - free.minY))
            let top = bounds.minY + fold.end + gap
            return controls(in: CGRect(x: free.minX + gap, y: top, width: free.width - 2 * gap, height: free.maxY - top - gap), .laptop, screen: screen, bar: bar)
        }
        if let fold, fold.axis == .vertical {
            let screen = CGRect(x: free.minX, y: free.minY, width: bounds.minX + fold.start - free.minX, height: free.height)
            let left = bounds.minX + fold.end + gap, width = free.maxX - left - gap
            let bar = CGRect(x: left, y: free.minY, width: width, height: barHeight)
            return controls(in: CGRect(x: left, y: bar.maxY + gap, width: width, height: free.maxY - bar.maxY - 2 * gap), .book, screen: screen, bar: bar)
        }
        if isSideways {
            let height = min(free.height, free.width / ratio), rest = free.height - height
            let hasRoom = rest >= barHeight
            var layout = ScreenLayout(position: .sideways, screen: free, bar: CGRect(x: free.minX, y: free.maxY, width: free.width, height: 0))
            if hasRoom {
                layout.screen.size.height -= barHeight
                layout.bar = CGRect(x: free.minX, y: layout.screen.maxY, width: free.width, height: barHeight)
            } else if !hasStrip { (layout.bar, layout.isBarFloating) = (floatingBar(free), true) }
            // The buttons below the picture stay free.
            if showsKeyboard { layout.keyboard = floatingKeyboard(keyboardPlace, in: layout.isBarFloating ? free : layout.screen) }
            return layout
        }
        let line = hasStrip ? 24 : barHeight
        // A tall Mac screen leaves enough for the smallest keyboard and pads.
        let most = showsKeyboard ? free.height - line - leastKeyboard - gap - leastPads - 8 : free.height * 0.6
        let screen = CGRect(x: free.minX, y: free.minY, width: free.width, height: min(free.width / ratio, free.height * 0.6, most))
        let bar = CGRect(x: free.minX, y: screen.maxY, width: free.width, height: line)
        return controls(in: CGRect(x: free.minX + gap, y: bar.maxY + 2, width: free.width - 2 * gap, height: free.maxY - bar.maxY - 2 - gap), .upright, screen: screen, bar: bar)
    }

    private static func floatingBar(_ free: CGRect) -> CGRect {
        CGRect(x: free.maxX - min(free.width, 230) - 8, y: free.minY + 8, width: min(free.width - 8, 230), height: 44)
    }

    /// The keyboard stays where the person put it, but always inside the screen.
    static func floatingKeyboard(_ wanted: CGRect?, in free: CGRect) -> CGRect {
        let most = CGSize(width: free.width - 16, height: free.height - 16)
        let width = min(most.width, max(280, wanted?.width ?? min(520, free.width * 0.62)))
        let height = min(most.height, max(leastKeyboard, width * 0.46))
        let place = wanted?.origin ?? CGPoint(x: free.maxX - width - 8, y: free.maxY - height - 8)
        return CGRect(x: min(max(place.x, free.minX + 8), free.maxX - width - 8), y: min(max(place.y, free.minY + 8), free.maxY - height - 8), width: width, height: height)
    }
}
