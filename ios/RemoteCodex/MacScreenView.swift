import AVFoundation
import UIKit

/// Everything a finger can ask the Mac to do. Points are on the Mac's screen.
@MainActor
protocol PointerTarget: AnyObject {
    var pointer: CGPoint { get }
    func movePointer(to point: CGPoint)
    func press(_ isDown: Bool, right: Bool, clicks: Int)
    func scroll(by move: CGPoint)
    func shortcut(_ code: Int, _ flags: MacKey.Flags)
}

/// Counts quick clicks at one place, so two taps open a file.
struct ClickCounter {
    private var last: (time: TimeInterval, point: CGPoint, count: Int)?
    mutating func count(at point: CGPoint, time: TimeInterval) -> Int {
        let isSame = last.map { time - $0.time < 0.4 && hypot($0.point.x - point.x, $0.point.y - point.y) < 24 } ?? false
        let count = isSame ? (last?.count ?? 0) % 3 + 1 : 1
        last = (time, point, count)
        return count
    }
}

/// Keeps scrolling for a moment after the finger leaves, like a trackpad.
@MainActor
final class ScrollMomentum: NSObject {
    var onScroll: ((CGPoint) -> Void)?
    private var speed = CGPoint.zero
    private var link: CADisplayLink?

    func start(_ speed: CGPoint) {
        stop()
        guard hypot(speed.x, speed.y) > 120 else { return }
        self.speed = speed
        let link = CADisplayLink(target: self, selector: #selector(step))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    func stop() { link?.invalidate(); link = nil }

    @objc private func step(_ link: CADisplayLink) {
        let time = link.targetTimestamp - link.timestamp
        onScroll?(CGPoint(x: speed.x * time, y: speed.y * time))
        let rest = pow(0.03, time)
        speed = CGPoint(x: speed.x * rest, y: speed.y * rest)
        if hypot(speed.x, speed.y) < 20 { stop() }
    }
}

/// The Mac's picture. Fingers work on it directly: tap to click, slide to scroll, pinch to zoom, hold to drag or right-click.
final class MacScreenView: UIView, UIGestureRecognizerDelegate {
    weak var target: PointerTarget?
    var onZoom: (() -> Void)?
    var onTap: (() -> Void)?
    var geometry = ScreenGeometry(mac: CGSize(width: 1920, height: 1080)) { didSet { if geometry != oldValue { place() } } }
    var pointer = CGPoint.zero { didSet { placePointer() } }
    var isPointerHidden = true { didSet { placePointer() } }

    private let video = AVSampleBufferDisplayLayer()
    private let arrow = CAShapeLayer()
    private var clicks = ClickCounter()
    private let momentum = ScrollMomentum()
    private var held: CGPoint?
    private var isDragging = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        backgroundColor = .black
        isMultipleTouchEnabled = true
        video.videoGravity = .resize
        layer.addSublayer(video)
        let shape = UIBezierPath()
        for (index, point) in [(0, 0), (0, 16.5), (3.9, 12.9), (6.4, 18.6), (8.9, 17.5), (6.4, 11.9), (11.6, 11.9)].enumerated() {
            let point = CGPoint(x: point.0, y: point.1)
            index == 0 ? shape.move(to: point) : shape.addLine(to: point)
        }
        shape.close()
        arrow.path = shape.cgPath
        arrow.fillColor = UIColor.black.cgColor
        arrow.strokeColor = UIColor.white.cgColor
        arrow.lineWidth = 1.2
        arrow.anchorPoint = .zero
        layer.addSublayer(arrow)
        momentum.onScroll = { [weak self] in self?.target?.scroll(by: $0) }

        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        let rightTap = UITapGestureRecognizer(target: self, action: #selector(rightTapped))
        rightTap.numberOfTouchesRequired = 2
        let hold = UILongPressGestureRecognizer(target: self, action: #selector(holding))
        hold.minimumPressDuration = 0.4
        let slide = UIPanGestureRecognizer(target: self, action: #selector(slid))
        slide.maximumNumberOfTouches = 1
        let move = UIPanGestureRecognizer(target: self, action: #selector(moved))
        (move.minimumNumberOfTouches, move.maximumNumberOfTouches) = (2, 2)
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinched))
        for direction in [UISwipeGestureRecognizer.Direction.left, .right, .up] {
            let swipe = UISwipeGestureRecognizer(target: self, action: #selector(swiped))
            (swipe.numberOfTouchesRequired, swipe.direction) = (3, direction)
            addGestureRecognizer(swipe)
        }
        for gesture in [tap, rightTap, hold, slide, move, pinch] {
            gesture.delegate = self
            addGestureRecognizer(gesture)
        }
        isAccessibilityElement = true
        accessibilityLabel = "Mac screen"
        accessibilityTraits = .allowsDirectInteraction
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func gestureRecognizer(_ first: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith second: UIGestureRecognizer) -> Bool {
        let both = [first, second]
        return both.contains { $0 is UIPinchGestureRecognizer } && both.contains { ($0 as? UIPanGestureRecognizer)?.minimumNumberOfTouches == 2 }
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        momentum.stop()
        super.touchesBegan(touches, with: event)
    }

    // MARK: Picture

    /// Returns false when the picture has to start over with a complete one.
    func show(_ sample: CMSampleBuffer) -> Bool {
        let renderer = video.sampleBufferRenderer
        if renderer.status == .failed || renderer.requiresFlushToResumeDecoding {
            renderer.flush()
            return false
        }
        renderer.enqueue(sample)
        return true
    }

    func clear() { video.sampleBufferRenderer.flush(removingDisplayedImage: true) }

    private func place() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        video.bounds = CGRect(x: 0, y: 0, width: geometry.mac.width * geometry.scale, height: geometry.mac.height * geometry.scale)
        video.position = geometry.view(CGPoint(x: geometry.mac.width / 2, y: geometry.mac.height / 2))
        CATransaction.commit()
        placePointer()
        onZoom?()
    }

    private func placePointer() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        arrow.position = geometry.view(pointer)
        arrow.isHidden = isPointerHidden
        CATransaction.commit()
    }

    // MARK: Fingers

    @objc private func tapped(_ gesture: UITapGestureRecognizer) {
        let place = gesture.location(in: self)
        onTap?()
        target?.movePointer(to: geometry.mac(place))
        let count = clicks.count(at: place, time: CACurrentMediaTime())
        target?.press(true, right: false, clicks: count)
        target?.press(false, right: false, clicks: count)
    }

    @objc private func rightTapped(_ gesture: UITapGestureRecognizer) {
        target?.movePointer(to: geometry.mac(gesture.location(in: self)))
        rightClick()
    }

    private func rightClick() {
        target?.press(true, right: true, clicks: 1)
        target?.press(false, right: true, clicks: 1)
    }

    @objc private func holding(_ gesture: UILongPressGestureRecognizer) {
        let place = gesture.location(in: self)
        switch gesture.state {
        case .began:
            (held, isDragging) = (place, false)
            target?.movePointer(to: geometry.mac(place))
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        case .changed:
            guard let held else { return }
            if !isDragging, hypot(place.x - held.x, place.y - held.y) > 8 {
                isDragging = true
                target?.press(true, right: false, clicks: 1)
            }
            if isDragging { target?.movePointer(to: geometry.mac(place)) }
        case .ended, .cancelled, .failed:
            if isDragging { target?.press(false, right: false, clicks: 1) } else if gesture.state == .ended { rightClick() }
            (held, isDragging) = (nil, false)
        default: break
        }
    }

    @objc private func slid(_ gesture: UIPanGestureRecognizer) {
        if gesture.state == .began { target?.movePointer(to: geometry.mac(gesture.location(in: self))) }
        target?.scroll(by: geometry.distance(gesture.translation(in: self)))
        gesture.setTranslation(.zero, in: self)
        if gesture.state == .ended { momentum.start(geometry.distance(gesture.velocity(in: self))) }
    }

    @objc private func moved(_ gesture: UIPanGestureRecognizer) {
        geometry.drag(by: gesture.translation(in: self))
        gesture.setTranslation(.zero, in: self)
    }

    @objc private func pinched(_ gesture: UIPinchGestureRecognizer) {
        guard gesture.state == .changed || gesture.state == .began else { return }
        geometry.zoom(to: geometry.zoom * gesture.scale, around: gesture.location(in: self))
        gesture.scale = 1
    }

    @objc private func swiped(_ gesture: UISwipeGestureRecognizer) {
        // The Spaces shortcuts of macOS: control with an arrow.
        target?.shortcut(gesture.direction == .left ? 124 : gesture.direction == .right ? 123 : 126, [.control, .function])
    }
}
