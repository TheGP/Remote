import UIKit

enum ScreenStyle {
    static let accent = UIColor(red: 0.47, green: 0.70, blue: 0.58, alpha: 1)
    static let body = UIColor(white: 0.07, alpha: 1)
    static let pad = UIColor(white: 0.17, alpha: 1)
    static let key = UIColor(white: 0.21, alpha: 1)
    static let pressed = UIColor(white: 0.38, alpha: 1)
    static let text = UIColor(white: 0.94, alpha: 1)
    static let quiet = UIColor(white: 0.68, alpha: 1)
}

/// Works like the trackpad of a MacBook. One finger moves the pointer, a tap clicks, two fingers scroll or right-click.
/// Tap and then hold to drag.
final class PointerPad: UIView {
    weak var target: PointerTarget?
    private var touches: [UITouch] = []
    private var began = 0.0, travelled: CGFloat = 0, most = 0
    private var clicks = ClickCounter(), tappedAt = -1.0, isDragging = false
    private var speed = CGPoint.zero, movedAt = 0.0
    private let momentum = ScrollMomentum()
    private let sign = UIImageView(image: UIImage(systemName: "cursorarrow", withConfiguration: UIImage.SymbolConfiguration(pointSize: 20)))

    override init(frame: CGRect) {
        super.init(frame: frame)
        isMultipleTouchEnabled = true
        backgroundColor = ScreenStyle.pad
        layer.cornerRadius = 14
        sign.tintColor = ScreenStyle.quiet
        addSubview(sign)
        momentum.onScroll = { [weak self] in self?.target?.scroll(by: $0) }
        isAccessibilityElement = true
        accessibilityLabel = "Trackpad"
        accessibilityTraits = .allowsDirectInteraction
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        sign.sizeToFit()
        sign.center = CGPoint(x: bounds.midX, y: bounds.midY)
    }

    /// Slow movements are exact and quick ones cross the whole screen.
    static func step(_ move: CGPoint, seconds: Double) -> CGPoint {
        let speed = hypot(move.x, move.y) / max(seconds, 0.004)
        let gain = 1 + min(3.2, max(0, (speed - 60) / 280))
        return CGPoint(x: move.x * gain, y: move.y * gain)
    }

    override func touchesBegan(_ new: Set<UITouch>, with event: UIEvent?) {
        momentum.stop()
        if touches.isEmpty {
            (began, travelled, most, speed) = (CACurrentMediaTime(), 0, 0, .zero)
            movedAt = began
        }
        touches += new
        most = max(most, touches.count)
        backgroundColor = UIColor(white: 0.2, alpha: 1)
    }

    override func touchesMoved(_ moved: Set<UITouch>, with event: UIEvent?) {
        guard let first = touches.first, moved.contains(first) || touches.count > 1 else { return }
        let active = moved.filter(touches.contains)
        guard !active.isEmpty else { return }
        let sum = active.reduce(CGPoint.zero) { sum, touch in
            let now = touch.location(in: self), before = touch.previousLocation(in: self)
            return CGPoint(x: sum.x + now.x - before.x, y: sum.y + now.y - before.y)
        }
        let move = CGPoint(x: sum.x / CGFloat(touches.count), y: sum.y / CGFloat(touches.count))
        travelled += hypot(move.x, move.y)
        let now = CACurrentMediaTime(), seconds = now - movedAt
        movedAt = now
        guard travelled > 3 else { return }
        if touches.count == 1, most == 1 {
            if !isDragging, tappedAt > 0, began - tappedAt < 0.3 {
                isDragging = true
                target?.press(true, right: false, clicks: 1)
            }
            let step = Self.step(move, seconds: seconds), from = target?.pointer ?? .zero
            target?.movePointer(to: CGPoint(x: from.x + step.x, y: from.y + step.y))
        } else if touches.count == 2 {
            let step = CGPoint(x: move.x * 2.4, y: move.y * 2.4)
            target?.scroll(by: step)
            if seconds > 0 { speed = CGPoint(x: step.x / seconds, y: step.y / seconds) }
        }
    }

    override func touchesEnded(_ old: Set<UITouch>, with event: UIEvent?) { finish(old, isCancelled: false) }
    override func touchesCancelled(_ old: Set<UITouch>, with event: UIEvent?) { finish(old, isCancelled: true) }

    private func finish(_ old: Set<UITouch>, isCancelled: Bool) {
        touches.removeAll { old.contains($0) }
        guard touches.isEmpty else { return }
        backgroundColor = ScreenStyle.pad
        let now = CACurrentMediaTime()
        if isDragging {
            isDragging = false
            target?.press(false, right: false, clicks: 1)
        } else if !isCancelled, now - began < 0.3, travelled <= 8 {
            let isRight = most == 2
            guard most <= 2 else { return }
            let count = isRight ? 1 : clicks.count(at: target?.pointer ?? .zero, time: now)
            target?.press(true, right: isRight, clicks: count)
            target?.press(false, right: isRight, clicks: count)
            tappedAt = isRight ? -1 : now
            return
        } else if most == 2, now - movedAt < 0.08 { momentum.start(speed) }
        tappedAt = -1
    }
}

/// Hold it to magnify the screen around the pointer, and slide to look around. 2× and 3× stay on and turn it into a small map.
final class ZoomPad: UIView {
    /// The zoom to show, and whether it should stay.
    var onZoom: ((CGFloat) -> Void)?
    var onLook: ((CGPoint) -> Void)?
    var onPlace: ((CGPoint) -> Void)?
    var geometry = ScreenGeometry(mac: CGSize(width: 1920, height: 1080)) { didSet { if geometry != oldValue { setNeedsLayout() } } }

    private var locked: CGFloat?
    private let sign = UIImageView(image: UIImage(systemName: "plus.magnifyingglass", withConfiguration: UIImage.SymbolConfiguration(pointSize: 20)))
    private let map = CALayer(), part = CALayer()
    private lazy var buttons = [2, 3].map { level -> UIButton in
        var style = UIButton.Configuration.plain()
        style.background.cornerRadius = 9
        style.title = "\(level)×"
        style.contentInsets = .init(top: 6, leading: 10, bottom: 6, trailing: 10)
        let button = UIButton(configuration: style, primaryAction: UIAction { [weak self] _ in self?.lock(CGFloat(level)) })
        button.tag = level
        button.accessibilityLabel = "Keep \(level) times zoom"
        return button
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = ScreenStyle.pad
        layer.cornerRadius = 14
        clipsToBounds = true
        for line in [map, part] {
            line.borderWidth = 1.5
            line.cornerRadius = 3
            layer.addSublayer(line)
        }
        map.borderColor = UIColor(white: 0.42, alpha: 1).cgColor
        part.borderColor = ScreenStyle.accent.cgColor
        sign.tintColor = ScreenStyle.accent
        addSubview(sign)
        buttons.forEach(addSubview)
        style()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private func lock(_ level: CGFloat) {
        locked = locked == level ? nil : level
        style()
        onZoom?(locked ?? 1)
    }

    /// Pinching the picture back to its full size also ends a kept zoom.
    func pictureZoomed(to zoom: CGFloat) {
        guard locked != nil, zoom <= 1 else { return }
        locked = nil
        style()
    }

    private func style() {
        for button in buttons {
            let isOn = locked == CGFloat(button.tag)
            button.configuration?.baseForegroundColor = isOn ? .black : ScreenStyle.text
            button.configuration?.background.backgroundColor = isOn ? ScreenStyle.accent : ScreenStyle.pressed
            button.accessibilityTraits = isOn ? [.button, .selected] : .button
        }
        setNeedsLayout()
    }

    private var mapFrame: CGRect {
        let room = CGRect(x: 12, y: 10, width: bounds.width - 24, height: bounds.height - 58)
        guard room.width > 40, room.height > 24 else { return .zero }
        let scale = min(room.width / geometry.mac.width, room.height / geometry.mac.height)
        let size = CGSize(width: geometry.mac.width * scale, height: geometry.mac.height * scale)
        return CGRect(x: room.midX - size.width / 2, y: room.midY - size.height / 2, width: size.width, height: size.height)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        var left: CGFloat = 8
        for button in buttons {
            let size = button.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
            button.frame = CGRect(x: left, y: bounds.height - 42, width: max(44, size.width), height: 36)
            left += button.frame.width + 6
        }
        let place = mapFrame, showsMap = locked != nil && place.width > 0
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        (map.isHidden, part.isHidden) = (!showsMap, !showsMap)
        if showsMap {
            let scale = place.width / geometry.mac.width, seen = geometry.visible
            map.frame = place
            part.frame = CGRect(x: place.minX + seen.minX * scale, y: place.minY + seen.minY * scale, width: seen.width * scale, height: seen.height * scale)
        }
        CATransaction.commit()
        sign.isHidden = showsMap
        sign.sizeToFit()
        sign.center = CGPoint(x: bounds.midX, y: max(24, bounds.midY - 14))
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        if locked == nil { onZoom?(2.5) } else { look(touches) }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard locked == nil else { look(touches); return }
        guard let touch = touches.first else { return }
        let now = touch.location(in: self), before = touch.previousLocation(in: self)
        onLook?(CGPoint(x: now.x - before.x, y: now.y - before.y))
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) { if locked == nil { onZoom?(1) } }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { if locked == nil { onZoom?(1) } }

    private func look(_ touches: Set<UITouch>) {
        guard let touch = touches.first, mapFrame.width > 0 else { return }
        let place = touch.location(in: self), scale = geometry.mac.width / mapFrame.width
        onPlace?(CGPoint(x: (place.x - mapFrame.minX) * scale, y: (place.y - mapFrame.minY) * scale))
    }
}
