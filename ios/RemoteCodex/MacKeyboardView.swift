import UIKit

/// A Mac keyboard for thumbs. A touch between two keys counts for the nearer one, and keys work while others are held.
final class MacKeyboardView: UIView {
    var onSend: (([String: Any]) -> Void)?
    /// True while the Speak key is held.
    var onSpeak: ((Bool) -> Void)?
    /// Set when the keyboard floats over the picture, to move and resize it.
    var onMove: ((CGRect) -> Void)? { didSet { handle.isHidden = onMove == nil; corner.isHidden = onMove == nil } }
    var isListening = false { didSet { style() } }

    private(set) var page: KeyboardPage?
    private var chosen: KeyboardPage?
    private var state = KeyboardState()
    private var keys: [(key: MacKey, view: KeyView)] = []
    private var active: [UITouch: (index: Int, repeating: Timer?)] = [:]
    private let tabs = UISegmentedControl()
    private let handle = UIImageView(image: UIImage(systemName: "arrow.up.and.down.and.arrow.left.and.right"))
    private let corner = UIImageView(image: UIImage(systemName: "arrow.up.left.and.arrow.down.right"))
    private var before = CGRect.zero
    private let tick = UIImpactFeedbackGenerator(style: .light)

    override init(frame: CGRect) {
        super.init(frame: frame)
        isMultipleTouchEnabled = true
        backgroundColor = ScreenStyle.body
        layer.cornerRadius = 14
        tabs.addAction(UIAction { [weak self] _ in self?.choose() }, for: .valueChanged)
        tabs.setTitleTextAttributes([.font: UIFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: ScreenStyle.text], for: .normal)
        addSubview(tabs)
        for (view, action, label) in [(handle, #selector(moved), "Move keyboard"), (corner, #selector(resized), "Resize keyboard")] {
            view.tintColor = ScreenStyle.quiet
            view.contentMode = .center
            view.isUserInteractionEnabled = true
            view.isHidden = true
            view.isAccessibilityElement = true
            view.accessibilityLabel = label
            view.addGestureRecognizer(UIPanGestureRecognizer(target: self, action: action))
            addSubview(view)
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private func choose() {
        guard let title = tabs.titleForSegment(at: tabs.selectedSegmentIndex) else { return }
        chosen = KeyboardPage(rawValue: title)
        setNeedsLayout()
    }

    func releaseAll() {
        for (_, press) in active { press.repeating?.invalidate() }
        active = [:]
        state.releaseAll().forEach { onSend?($0) }
        onSpeak?(false)
        style()
    }

    // MARK: Layout

    override func layoutSubviews() {
        super.layoutSubviews()
        let pages = KeyboardPage.pages(width: bounds.width)
        let next = chosen.flatMap { pages.contains($0) ? $0 : nil } ?? pages[0]
        if tabs.numberOfSegments != pages.count {
            tabs.removeAllSegments()
            for (index, page) in pages.enumerated() { tabs.insertSegment(withTitle: page.rawValue, at: index, animated: false) }
        }
        tabs.selectedSegmentIndex = pages.firstIndex(of: next) ?? 0
        if next != page { show(next) }
        let side: CGFloat = onMove == nil ? 4 : 44
        tabs.frame = CGRect(x: max(side, bounds.midX - 170), y: 4, width: min(340, bounds.width - 2 * side), height: 28)
        handle.frame = CGRect(x: 0, y: 0, width: 44, height: 36)
        corner.frame = CGRect(x: bounds.width - 44, y: 0, width: 44, height: 36)

        let space = CGRect(x: 4, y: 36, width: bounds.width - 8, height: bounds.height - 40), gap: CGFloat = bounds.width > 500 ? 5 : 4
        let rows = next.rows, share = rows.map { row in next == .laptop && row.first?.label == "esc" ? 0.68 : 1.0 }
        let unit = (space.height - gap * CGFloat(rows.count - 1)) / share.reduce(0, +)
        var index = 0, top = space.minY
        for (row, part) in zip(rows, share) {
            let most = rows.map { $0.reduce(0) { $0 + $1.width } }.max() ?? 1, own = row.reduce(0) { $0 + $1.width }
            // Short letter rows keep the size of the keys above and sit in the middle.
            let full = next == .letters && own < most && own >= most - 1.01 ? most : own
            let key = (space.width + gap) / full
            var left = space.minX + (space.width + gap - key * own) / 2
            for item in row {
                keys[index].view.frame = CGRect(x: left, y: top, width: key * item.width - gap, height: unit * part)
                left += key * item.width
                index += 1
            }
            top += unit * part + gap
        }
    }

    private func show(_ next: KeyboardPage) {
        releaseAll()
        page = next
        keys.forEach { $0.view.removeFromSuperview() }
        keys = next.rows.flatMap { $0 }.map { ($0, KeyView($0)) }
        for (key, view) in keys {
            view.onActivate = { [weak self] in self?.type(key) }
            insertSubview(view, at: 0)
        }
        style()
    }

    private func style() {
        let isShifted = state.flags.contains(.shift)
        for (index, item) in keys.enumerated() {
            var isOn = false, stays = false
            switch item.key.kind {
            case .modifier(let flag): (isOn, stays) = (state.flags.contains(flag), state.latches[flag] == .on)
            case .capsLock: (isOn, stays) = (state.isCapsLocked, true)
            case .speak: isOn = isListening
            default: break
            }
            item.view.show(isShifted: isShifted, isCaps: state.isCapsLocked, isPressed: active.values.contains { $0.index == index }, isOn: isOn, stays: stays)
        }
    }

    // MARK: Touches

    private func nearest(_ point: CGPoint) -> Int? {
        keys.indices.min { distance(point, keys[$0].view.frame) < distance(point, keys[$1].view.frame) }
    }

    private func distance(_ point: CGPoint, _ frame: CGRect) -> CGFloat {
        hypot(max(frame.minX - point.x, 0, point.x - frame.maxX), max(frame.minY - point.y, 0, point.y - frame.maxY))
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        return hit is KeyView ? self : hit
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches {
            let point = touch.location(in: self)
            guard point.y > 34, let index = nearest(point) else { continue }
            let key = keys[index].key
            tick.impactOccurred(intensity: 0.5)
            if key.kind == .speak { onSpeak?(true) }
            state.down(key).forEach { onSend?($0) }
            var timer: Timer?
            if key.repeats {
                timer = Timer.scheduledTimer(withTimeInterval: 0.42, repeats: false) { [weak self] _ in
                    MainActor.assumeIsolated { self?.repeatKey(touch) }
                }
            }
            active[touch] = (index, timer)
        }
        style()
    }

    private func repeatKey(_ touch: UITouch) {
        guard let press = active[touch] else { return }
        let key = keys[press.index].key
        active[touch]?.repeating = Timer.scheduledTimer(withTimeInterval: 0.07, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.active[touch] != nil else { return }
                self.state.down(key, isRepeat: true).forEach { self.onSend?($0) }
            }
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) { lift(touches) }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { lift(touches) }

    private func lift(_ touches: Set<UITouch>) {
        for touch in touches {
            guard let press = active.removeValue(forKey: touch) else { continue }
            press.repeating?.invalidate()
            let key = keys[press.index].key
            if key.kind == .speak { onSpeak?(false) }
            state.up(key).forEach { onSend?($0) }
        }
        style()
    }

    /// One whole key press, for VoiceOver. The Speak key switches on and off there.
    private func type(_ key: MacKey) {
        if key.kind == .speak { onSpeak?(!isListening); return }
        (state.down(key) + state.up(key)).forEach { onSend?($0) }
        style()
    }

    // MARK: Floating

    @objc private func moved(_ gesture: UIPanGestureRecognizer) {
        if gesture.state == .began { before = frame }
        let move = gesture.translation(in: superview)
        onMove?(before.offsetBy(dx: move.x, dy: move.y))
    }

    @objc private func resized(_ gesture: UIPanGestureRecognizer) {
        if gesture.state == .began { before = frame }
        let move = gesture.translation(in: superview), width = max(280, before.width + move.x), height = max(150, width * 0.46)
        onMove?(CGRect(x: before.minX, y: before.maxY - height, width: width, height: height))
    }
}

private final class KeyView: UIView {
    var onActivate: (() -> Void)?
    private let key: MacKey
    private let main = UILabel(), second = UILabel(), image = UIImageView()

    init(_ key: MacKey) {
        self.key = key
        super.init(frame: .zero)
        layer.cornerRadius = 6
        for label in [main, second] {
            label.textAlignment = .center
            label.adjustsFontSizeToFitWidth = true
            label.minimumScaleFactor = 0.5
            label.numberOfLines = key.label.contains(" ") ? 2 : 1
            addSubview(label)
        }
        if let symbol = key.symbol { image.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 15)) }
        image.contentMode = .center
        addSubview(image)
        isAccessibilityElement = true
        accessibilityTraits = .keyboardKey
        accessibilityLabel = key.name ?? key.label
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func accessibilityActivate() -> Bool { onActivate?(); return true }

    override func layoutSubviews() {
        super.layoutSubviews()
        let inner = bounds.insetBy(dx: 2, dy: 1)
        image.frame = bounds
        guard case .character(let plain, let shifted) = key.kind, plain.first?.isLetter != true, plain != shifted, bounds.height > 30 else {
            second.isHidden = true
            main.frame = inner
            return
        }
        second.isHidden = false
        second.frame = CGRect(x: inner.minX, y: inner.minY + 2, width: inner.width, height: inner.height / 2 - 2)
        main.frame = CGRect(x: inner.minX, y: inner.midY - 2, width: inner.width, height: inner.height / 2)
    }

    func show(isShifted: Bool, isCaps: Bool, isPressed: Bool, isOn: Bool, stays: Bool) {
        backgroundColor = isOn ? (stays ? ScreenStyle.accent : ScreenStyle.accent.withAlphaComponent(0.6)) : isPressed ? ScreenStyle.pressed : ScreenStyle.key
        let color = isOn ? UIColor.black : ScreenStyle.text
        (main.textColor, second.textColor, image.tintColor) = (color, isShifted ? color : ScreenStyle.quiet, color)
        main.isHidden = key.symbol != nil
        accessibilityValue = isOn ? "On" : nil
        guard case .character(let plain, let shifted) = key.kind else {
            main.text = key.label
            main.font = .systemFont(ofSize: key.label.count > 2 ? 12 : 16, weight: .medium)
            return
        }
        let isLetter = plain.first?.isLetter == true
        main.text = isLetter && isShifted != isCaps ? shifted : plain
        main.font = .systemFont(ofSize: isLetter ? 19 : 15)
        second.text = shifted
        second.font = .systemFont(ofSize: 12)
    }
}
