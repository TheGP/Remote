import CoreMedia
import UIKit

/// Lets the live screen decide about the status bar and the screen's edges.
final class ScreenNavigationController: UINavigationController {
    override init(rootViewController: UIViewController) {
        super.init(rootViewController: rootViewController)
        modalPresentationStyle = .fullScreen
        overrideUserInterfaceStyle = .dark
    }

    override init(nibName: String?, bundle: Bundle?) { super.init(nibName: nibName, bundle: bundle) }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override var childForStatusBarHidden: UIViewController? { topViewController }
    override var childForHomeIndicatorAutoHidden: UIViewController? { topViewController }
    override var childForScreenEdgesDeferringSystemGestures: UIViewController? { topViewController }
}

/// Shows the Mac's screen live and controls it. The layout follows how the iPhone Duo is held.
final class ScreenViewController: UIViewController, PointerTarget {
    private let name: String
    private let connect: () throws -> any ScreenLink
    private let speech: ((String) -> [String: Any])?
    private let assist: ((AssistantOrder) -> Void)?
    private let read: ((String) async -> SpokenGuess?)?
    private var stream: ScreenStream?
    private var isForeground = true, hasAnswer = false, hasPicture = false, tries = 0
    private let patience: Duration

    private(set) var pointer = CGPoint(x: 960, y: 540)
    private var movedAt = 0.0, refreshedAt = 0.0
    private var showsKeyboard = true, showsFloatingKeyboard = false, isFull = false
    private var keyboardPlace: CGRect?
    private var arranged: ScreenLayout?
    private var wantsSpeech = false
    /// Spoken words are either typed on the Mac or an order.
    private var isOrder = false, orderedAt = 0.0
    private(set) var assistant = Assistant()
    /// The AI stopped because the person used the Mac, or because they said so.
    private var isPaused = false, hasOrdered = false, isClosed = false
    private var canName = false, canGo = false, waiting: [Int: (MacAnswer) -> Void] = [:], lastName = 0
    private enum MacAnswer { case done([String: Any]), notFound, silent }
    /// The order that the person is saying now, or said last.
    private lazy var run = newRun()
    private var canControl = true, isLocked = false
    /// Set while macOS asks for the password of the Mac: whether its field takes text now. Only the person may answer.
    private var passwordField: Bool?
    /// What the window of macOS says, for example which app wants to install something.
    private var passwordReason = ""
    /// The AI had to stop for the password and goes on when that window is gone.
    private var goesOnLater = false, isCancelling = false
    private weak var prompt: UIAlertController?
    private var zoomLink: CADisplayLink?, zoomGoal: CGFloat = 1

    /// Holds everything, so all of it can lie on its side.
    private let stage = UIView()
    private let screen = MacScreenView(), trackpad = PointerPad(), zoomPad = ZoomPad(), keyboard = MacKeyboardView()
    private let bar = UIStackView(), barBack = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterialDark))
    private let details = UILabel(), spoken = UILabel()
    private let card = AssistantCard(), talk = UIButton(configuration: .filled())
    /// Keeps room for the button in the bar.
    private let talkSpace = UIView()
    private let reveal = UIButton(configuration: .gray())
    private let notice = UIStackView(), noticeText = UILabel(), spinner = UIActivityIndicatorView(style: .medium)
    private lazy var retry = UIButton(configuration: .filled(), primaryAction: UIAction(title: "Try again") { [weak self] _ in self?.tries = 0; self?.start() })
    private lazy var keyboardButton = button("keyboard", "Keyboard") { [weak self] in self?.toggleKeyboard() }
    private lazy var fullButton = button("arrow.up.left.and.arrow.down.right", "Full screen") { [weak self] in self?.setFull(self?.isFull == false) }
    private lazy var moreButton: UIButton = {
        let button = button("ellipsis", "More") {}
        button.menu = menu
        button.showsMenuAsPrimaryAction = true
        return button
    }()
    private var hiding: Task<Void, Never>?
    private var counted = (pictures: 0, bytes: 0, delay: 0), asked: [Int: Double] = [:], timer: Timer?

    /// `speech` passes an action to the dictation and returns its status. `connect` makes a new connection each time,
    /// because the old one is gone after the app was in the background. `assist` passes an order on to the AI in the chat.
    /// `read` asks the phone's own small AI how an order begins.
    init(name: String, patience: Duration = .seconds(10), speech: ((String) -> [String: Any])?, assist: ((AssistantOrder) -> Void)? = nil,
         read: ((String) async -> SpokenGuess?)? = nil, connect: @escaping () throws -> any ScreenLink) {
        (self.name, self.patience, self.speech, self.assist, self.read, self.connect) = (name, patience, speech, assist, read, connect)
        super.init(nibName: nil, bundle: nil)
        overrideUserInterfaceStyle = .dark
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    // MARK: Views

    override func loadView() {
        let root = FoldAwareView()
        root.backgroundColor = .black
        root.onFold = { [weak root] _ in root?.setNeedsLayout() }
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        screen.target = self
        trackpad.target = self
        screen.onZoom = { [weak self] in
            guard let self else { return }
            zoomPad.geometry = screen.geometry
            zoomPad.pictureZoomed(to: max(screen.geometry.zoom, zoomLink == nil ? 1 : zoomGoal))
        }
        zoomPad.onZoom = { [weak self] in self?.zoom(to: $0) }
        zoomPad.onLook = { [weak self] move in
            guard let self else { return }
            let move = screen.geometry.distance(move), center = screen.geometry.center
            screen.geometry.look(at: CGPoint(x: center.x + move.x * 3, y: center.y + move.y * 3))
        }
        zoomPad.onPlace = { [weak self] in self?.screen.geometry.look(at: $0) }
        keyboard.onSend = { [weak self] in self?.control($0) }
        keyboard.onSpeak = { [weak self] in self?.speak($0, isOrder: false) }
        card.onOrder = { [weak self] in self?.tell($0) }
        card.onContinue = { [weak self] in self?.goOn() }
        card.onPassword = { [weak self] in self?.askForPassword() }
        card.onCancel = { [weak self] in self?.cancelPassword() }
        card.onChat = { [weak self] in self?.leave() }
        card.onChange = { [weak self] in self?.placeNotes() }
        makeTalkButton()

        details.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        details.textColor = ScreenStyle.quiet
        details.setContentHuggingPriority(.init(1), for: .horizontal)
        details.setContentCompressionResistancePriority(.init(1), for: .horizontal)
        spoken.font = .systemFont(ofSize: 15)
        spoken.textColor = .white
        spoken.textAlignment = .center
        spoken.numberOfLines = 3
        spoken.backgroundColor = UIColor(white: 0, alpha: 0.75)
        spoken.layer.cornerRadius = 10
        spoken.clipsToBounds = true
        spoken.isHidden = true
        let chat = button("bubble.left", "Back to chat") { [weak self] in self?.leave() }
        for item in [details, talkSpace, chat, keyboardButton, fullButton, moreButton] { bar.addArrangedSubview(item) }
        talkSpace.widthAnchor.constraint(equalToConstant: 72).isActive = true
        bar.alignment = .center
        bar.isLayoutMarginsRelativeArrangement = true
        bar.insetsLayoutMarginsFromSafeArea = false
        barBack.layer.cornerRadius = 14
        barBack.clipsToBounds = true
        reveal.configuration?.image = UIImage(systemName: "ellipsis")
        reveal.configuration?.cornerStyle = .capsule
        reveal.alpha = 0.6
        reveal.accessibilityLabel = "Show buttons"
        reveal.addAction(UIAction { [weak self] _ in self?.showBar() }, for: .primaryActionTriggered)

        noticeText.numberOfLines = 0
        noticeText.textAlignment = .center
        noticeText.textColor = ScreenStyle.text
        noticeText.font = .preferredFont(forTextStyle: .callout)
        retry.tintColor = ScreenStyle.accent
        retry.configuration?.baseForegroundColor = .black
        notice.axis = .vertical
        notice.alignment = .center
        notice.spacing = 14
        for item in [spinner, noticeText, retry] { notice.addArrangedSubview(item) }

        for item in [screen, trackpad, zoomPad, notice, keyboard, card, spoken, talk, barBack, bar, reveal] { stage.addSubview(item) }
        view.addSubview(stage)
        makeNavigationItems()
        #if !IOS_27_0_SDK
        if #available(iOS 27.1, *) {
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (self: Self, _) in self.view.setNeedsLayout() }
        }
        #endif
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.count() } }
        assist?(.watch(true))
        start()
    }

    /// Hold it while speaking, or tap it to start and again to end.
    private func makeTalkButton() {
        talk.configuration?.image = UIImage(systemName: "waveform", withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold))
        talk.configuration?.cornerStyle = .capsule
        talk.configuration?.contentInsets = .zero
        talk.accessibilityLabel = "Speak an order"
        talk.isHidden = speech == nil || assist == nil
        talk.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            if wantsSpeech { speak(false, isOrder: true); orderedAt = 0 } else { orderedAt = CACurrentMediaTime(); speak(true, isOrder: true) }
        }, for: .touchDown)
        talk.addAction(UIAction { [weak self] _ in
            guard let self, wantsSpeech, isOrder, orderedAt > 0, CACurrentMediaTime() - orderedAt > 0.4 else { return }
            speak(false, isOrder: true)
        }, for: [.touchUpInside, .touchUpOutside, .touchCancel])
        styleTalkButton(isOn: false)
    }

    private func styleTalkButton(isOn: Bool) {
        talk.configuration?.baseBackgroundColor = isOn ? .systemRed : ScreenStyle.accent
        talk.configuration?.baseForegroundColor = isOn ? .white : .black
        talk.accessibilityValue = isOn ? "Listening" : nil
    }

    private func button(_ symbol: String, _ label: String, _ action: @escaping () -> Void) -> UIButton {
        var style = UIButton.Configuration.plain()
        style.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .medium))
        style.baseForegroundColor = ScreenStyle.text
        style.contentInsets = .zero
        let button = UIButton(configuration: style, primaryAction: UIAction { _ in action() })
        button.accessibilityLabel = label
        button.widthAnchor.constraint(equalToConstant: 46).isActive = true
        button.heightAnchor.constraint(equalToConstant: 40).isActive = true
        return button
    }

    private var menu: UIMenu {
        func item(_ title: String, _ symbol: String, _ code: Int, _ flags: MacKey.Flags) -> UIAction {
            UIAction(title: title, image: UIImage(systemName: symbol)) { [weak self] _ in self?.shortcut(code, flags) }
        }
        return UIMenu(children: [
            item("Mission Control", "rectangle.3.group", 126, [.control, .function]), item("Spotlight", "magnifyingglass", 49, .command),
            item("Next app", "square.on.square", 48, .command), item("Close window", "xmark.rectangle", 13, .command),
            UIAction(title: "Paste from iPhone", image: UIImage(systemName: "doc.on.clipboard")) { [weak self] _ in
                guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
                self?.control(["type": "text", "text": text])
            }
        ])
    }

    /// iOS draws these in the strip beside a closed iPhone Duo.
    private func makeNavigationItems() {
        func item(_ symbol: String, _ label: String, _ action: @escaping () -> Void) -> UIBarButtonItem {
            let item = UIBarButtonItem(primaryAction: UIAction(image: UIImage(systemName: symbol)) { _ in action() })
            item.accessibilityLabel = label
            return item
        }
        let more = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: menu)
        more.accessibilityLabel = "More"
        navigationItem.leftBarButtonItem = item("bubble.left", "Back to chat") { [weak self] in self?.leave() }
        navigationItem.trailingItemGroups = [.fixedGroup(items: [
            item("keyboard", "Keyboard") { [weak self] in self?.toggleKeyboard() },
            item("arrow.up.left.and.arrow.down.right", "Full screen") { [weak self] in self?.setFull(true) }, more
        ])]
    }

    // MARK: Layout

    private var hasStrip: Bool {
        #if IOS_27_0_SDK
        return false
        #else
        guard #available(iOS 27.1, *) else { return false }
        return traitCollection.verticalBarEdge != .unspecified
        #endif
    }

    private var isFloating: Bool { isFull || view.bounds.width > view.bounds.height && (view as? FoldAwareView)?.fold == nil }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        navigationController?.setNavigationBarHidden(isFull || !hasStrip, animated: false)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        arrange()
    }

    private func arrange() {
        let isTurned = isFull && ScreenLayout.isTurned(screen.geometry.mac, in: view.bounds.size)
        let size = view.bounds.size, own = view.safeAreaInsets
        stage.transform = isTurned ? CGAffineTransform(rotationAngle: .pi / 2) : .identity
        stage.bounds = CGRect(origin: .zero, size: isTurned ? CGSize(width: size.height, height: size.width) : size)
        stage.center = CGPoint(x: size.width / 2, y: size.height / 2)
        let safe = isTurned ? UIEdgeInsets(top: own.right, left: own.top, bottom: own.left, right: own.bottom) : own
        let layout = ScreenLayout.make(in: stage.bounds, safe: safe, fold: (view as? FoldAwareView)?.fold, mac: screen.geometry.mac,
                                       showsKeyboard: isFloating ? showsFloatingKeyboard : showsKeyboard, isFull: isFull, hasStrip: hasStrip, keyboardPlace: keyboardPlace)
        guard layout != arranged else { return }
        let wasFloating = arranged?.isBarFloating
        arranged = layout
        screen.frame = layout.screen
        var geometry = screen.geometry
        geometry.area = screen.bounds
        screen.geometry = geometry
        zoomPad.geometry = geometry

        keyboard.isHidden = layout.keyboard == nil
        if let frame = layout.keyboard { keyboard.frame = frame } else { keyboard.releaseAll() }
        keyboard.onMove = isFloating ? { [weak self] in self?.keyboardPlace = $0; self?.arrange() } : nil
        keyboard.layer.shadowOpacity = isFloating ? 0.5 : 0
        keyboard.alpha = isFloating ? 0.94 : 1

        (trackpad.isHidden, zoomPad.isHidden) = (layout.pads == nil, layout.pads == nil)
        if let pads = layout.pads {
            let half = (pads.width - 6) / 2
            trackpad.frame = CGRect(x: pads.minX, y: pads.minY, width: half, height: pads.height)
            zoomPad.frame = CGRect(x: pads.maxX - half, y: pads.minY, width: half, height: pads.height)
        }

        let inStrip = hasStrip && !isFull
        for item in bar.arrangedSubviews where item !== details { item.isHidden = inStrip }
        talkSpace.isHidden = !isTalkInBar(layout) || talk.isHidden
        details.isHidden = layout.isBarFloating || layout.bar.height == 0
        bar.directionalLayoutMargins = .init(top: 0, leading: layout.isBarFloating ? 6 : 12, bottom: 0, trailing: 6)
        bar.distribution = layout.isBarFloating ? .equalSpacing : .fill
        bar.frame = layout.bar
        barBack.frame = layout.bar
        reveal.frame = CGRect(x: layout.bar.maxX - 48, y: layout.bar.minY, width: 48, height: 40)
        if wasFloating != layout.isBarFloating { showBar() }
        fullButton.configuration?.image = UIImage(systemName: isFull ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
                                                  withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .medium))
        fullButton.accessibilityLabel = isFull ? "Leave full screen" : "Full screen"
        placeNotes()
        setNeedsStatusBarAppearanceUpdate()
        setNeedsUpdateOfHomeIndicatorAutoHidden()
        setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
    }

    /// The button's place is the line of details, or over the picture where there is no such line.
    private func isTalkInBar(_ layout: ScreenLayout) -> Bool { !layout.isBarFloating && layout.bar.height >= ScreenLayout.barHeight && !hasStrip }

    private func placeNotes() {
        guard let layout = arranged else { return }
        let area = layout.screen, isInBar = isTalkInBar(layout), side: CGFloat = 52, width = min(360, area.width - 32)
        noticeText.preferredMaxLayoutWidth = width
        let size = notice.systemLayoutSizeFitting(CGSize(width: width, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        notice.frame = CGRect(x: area.midX - width / 2, y: area.midY - size.height / 2, width: width, height: size.height)

        // Nothing covers the keys when the keyboard floats over the picture.
        let keys = layout.keyboard.flatMap { isFloating ? $0 : nil } ?? .null
        if isInBar {
            bar.layoutIfNeeded()
            talk.frame = CGRect(x: bar.frame.minX + talkSpace.frame.minX + 2, y: layout.bar.midY - 18, width: 68, height: 36)
        } else {
            let corner = CGRect(x: area.maxX - side - 10, y: area.maxY - side - 10, width: side, height: side)
            talk.frame = corner.intersects(keys) ? CGRect(x: corner.minX, y: max(area.minY, keys.minY - side - 10), width: side, height: side) : corner
        }
        talk.alpha = isInBar ? 1 : 0.85
        let room = min(400, area.width - (isInBar ? 24 : 2 * (side + 20)))
        let high = card.isHidden ? 0 : card.height(for: room)
        let bottom = max(area.minY + 4, area.maxY - 10 - high), under = layout.isBarFloating ? layout.bar.maxY + 8 : area.minY + 8
        let places = [CGPoint(x: area.midX - room / 2, y: bottom), CGPoint(x: area.minX + 10, y: bottom), CGPoint(x: area.minX + 10, y: under)]
            .map { CGRect(origin: $0, size: CGSize(width: room, height: high)) }
        card.place(places.first { !$0.intersects(keys) && (isInBar || !$0.intersects(talk.frame)) } ?? places[2])
        let words = spoken.sizeThatFits(CGSize(width: width - 24, height: 200))
        let isCardLow = high > 0 && card.frame.minY == bottom
        let top = isCardLow ? card.frame.minY - words.height - 22 : area.maxY - words.height - 28
        spoken.frame = CGRect(x: area.midX - (words.width + 24) / 2, y: max(area.minY + 4, top), width: words.width + 24, height: words.height + 14)
    }

    /// Over the picture, the buttons shrink to one after a moment.
    private func showBar() {
        hiding?.cancel()
        let isFloating = arranged?.isBarFloating == true
        (bar.isHidden, barBack.isHidden, reveal.isHidden) = (false, !isFloating, true)
        guard isFloating else { return }
        hiding = Task { [weak self] in
            guard (try? await Task.sleep(for: .seconds(4))) != nil, let self, !UIAccessibility.isVoiceOverRunning else { return }
            (bar.isHidden, barBack.isHidden, reveal.isHidden) = (true, true, false)
        }
    }

    private func toggleKeyboard() {
        if isFloating { showsFloatingKeyboard.toggle() } else { showsKeyboard.toggle() }
        view.setNeedsLayout()
        showBar()
    }

    func setFull(_ isOn: Bool) {
        isFull = isOn
        if isOn { showsFloatingKeyboard = false }
        view.setNeedsLayout()
    }

    override var prefersStatusBarHidden: Bool { isFull }
    override var prefersHomeIndicatorAutoHidden: Bool { isFull }
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { isFull ? .all : [] }

    // MARK: Connection

    private func start() {
        stop()
        say("Connecting to \(name)…", isWorking: true)
        do {
            let next = ScreenStream(try connect())
            stream = next
            next.onMessage = { [weak self] in self?.receive($0) }
            next.onPicture = { [weak self] in self?.show($0, $1) }
            next.onEnd = { [weak self, weak next] reason in
                guard let self, stream === next else { return }
                ended(reason)
            }
            Task {
                do {
                    try await next.open(longestSide: 1920)
                    // A key that may only start the companion gets the companion, which waits without a word.
                    try await Task.sleep(for: patience)
                    guard stream === next, !hasAnswer else { return }
                    ended("\(name) did not show its screen. If its authorized_keys file limits this iPhone to the companion, the key needs a line without that limit.")
                } catch {
                    guard stream === next else { return }
                    ended(error.localizedDescription)
                }
            }
        } catch { ended(error.localizedDescription) }
    }

    private func stop() {
        let old = stream
        stream = nil
        old?.close()
        keyboard.releaseAll()
        (hasAnswer, hasPicture, canName) = (false, false, false)
        (asked, waiting) = ([:], [:])
    }

    private func ended(_ reason: String?) {
        let had = hasPicture
        stop()
        // A short gap in the network repairs itself.
        if had { tries = 0 }
        if reason == nil, isForeground, tries < 3 {
            tries += 1
            say("Connecting to \(name) again…", isWorking: true)
            Task {
                try? await Task.sleep(for: .seconds(1))
                if isForeground, stream == nil { start() }
            }
            return
        }
        say(reason ?? "The connection to \(name) was lost.", isWorking: false)
    }

    func pause() {
        isForeground = false
        speak(false, isOrder: isOrder)
        UIApplication.shared.isIdleTimerDisabled = false
        stop()
    }

    func resume() {
        guard !isForeground else { return }
        isForeground = true
        tries = 0
        start()
    }

    private func leave() {
        isClosed = true
        pause()
        assist?(.watch(false))
        timer?.invalidate()
        zoomLink?.invalidate()
        hiding?.cancel()
        dismiss(animated: true)
    }

    private func say(_ text: String?, isWorking: Bool) {
        notice.isHidden = text == nil
        noticeText.text = text
        retry.isHidden = isWorking
        spinner.isHidden = !isWorking
        isWorking ? spinner.startAnimating() : spinner.stopAnimating()
        screen.isPointerHidden = text != nil
        if text != nil { screen.clear() }
        placeNotes()
    }

    private func receive(_ message: [String: Any]) {
        hasAnswer = true
        switch message["type"] as? String {
        case "hello":
            guard let width = message["width"] as? Double, let height = message["height"] as? Double, width > 0, height > 0 else { return }
            screen.geometry.mac = CGSize(width: width, height: height)
            canControl = message["control"] as? Bool != false
            canName = message["names"] as? Bool == true
            canGo = message["pages"] as? Bool == true
            pointer = CGPoint(x: width / 2, y: height / 2)
            screen.pointer = pointer
            view.setNeedsLayout()
        case "pointer":
            guard let x = message["x"] as? Double, let y = message["y"] as? Double, CACurrentMediaTime() - movedAt > 1 else { return }
            pointer = CGPoint(x: x, y: y)
            screen.pointer = pointer
        case "named":
            guard let id = message["id"] as? Int, let answered = waiting.removeValue(forKey: id) else { return }
            answered(message["done"] as? Bool == true ? .done(message) : .notFound)
        case "password":
            passwordReason = String((message["reason"] as? String ?? "").prefix(400))
            passwordChanged(message["open"] as? Bool == true ? message["takesText"] as? Bool == true : nil)
        case "locked": isLocked = message["locked"] as? Bool == true
        case "problem":
            say(message["text"] as? String ?? "The Mac cannot show its screen.", isWorking: false)
            let old = stream
            stream = nil
            old?.close()
        case "pong":
            guard let id = message["id"] as? Int, let start = asked.removeValue(forKey: id) else { return }
            counted.delay = Int((CACurrentMediaTime() - start) * 1000)
        default: break
        }
    }

    private func show(_ sample: CMSampleBuffer, _ bytes: Int) {
        if !hasPicture {
            hasPicture = true
            say(nil, isWorking: false)
            UIApplication.shared.isIdleTimerDisabled = true
            // Words that were still being written when the connection ended.
            if let speech { speechChanged(speech("prepare")) }
        }
        counted.pictures += 1
        counted.bytes += bytes
        guard !screen.show(sample), CACurrentMediaTime() - refreshedAt > 0.5 else { return }
        refreshedAt = CACurrentMediaTime()
        stream?.send(["type": "refresh"])
    }

    private func count() {
        guard hasPicture else { details.text = name; return }
        details.text = !canControl ? "Allow Accessibility on the Mac to control it" : isLocked ? "\(name) is locked"
            : "\(counted.pictures) fps · \(counted.bytes / 1024) KB/s" + (counted.delay > 0 ? " · \(counted.delay) ms" : "")
        (counted.pictures, counted.bytes) = (0, 0)
        let id = (asked.keys.max() ?? 0) + 1
        asked = asked.filter { CACurrentMediaTime() - $0.value < 5 }
        asked[id] = CACurrentMediaTime()
        stream?.send(["type": "ping", "id": id])
    }

    // MARK: Control

    func movePointer(to point: CGPoint) {
        pointer = screen.geometry.clamp(point)
        movedAt = CACurrentMediaTime()
        screen.pointer = pointer
        screen.geometry.follow(pointer)
        control(["type": "move", "x": pointer.x, "y": pointer.y])
    }

    func press(_ isDown: Bool, right: Bool, clicks: Int) {
        if isDown { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
        control(["type": "button", "button": right ? "right" : "left", "down": isDown, "clicks": clicks, "x": pointer.x, "y": pointer.y])
    }

    func scroll(by move: CGPoint) {
        guard move != .zero else { return }
        control(["type": "scroll", "dx": move.x, "dy": move.y])
    }

    func shortcut(_ code: Int, _ flags: MacKey.Flags) {
        for isDown in [true, false] { control(KeyboardState.key(code, isDown, flags)) }
    }

    /// Everything the person does on the Mac. Two hands on one pointer do not work, so the AI stops at once.
    /// While it waits for an answer it does nothing, and the person may look around first.
    private func control(_ message: [String: Any]) {
        if assistant.isWorking, assistant.isOnScreen, assistant.question == nil, !isPaused, canControl, passwordField == nil {
            isPaused = true
            assist?(.stop)
            showAssistant()
        }
        stream?.send(message)
    }

    /// Glides to the new size, so the eye keeps its place.
    private func zoom(to level: CGFloat) {
        zoomGoal = level
        guard !UIAccessibility.isReduceMotionEnabled else {
            screen.geometry.zoom(to: level, around: screen.geometry.view(pointer))
            return
        }
        guard zoomLink == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(zoomStep))
        link.add(to: .main, forMode: .common)
        zoomLink = link
    }

    @objc private func zoomStep(_ link: CADisplayLink) {
        let now = screen.geometry.zoom, rest = zoomGoal - now
        let next = abs(rest) < 0.02 ? zoomGoal : now + rest * min(1, (link.targetTimestamp - link.timestamp) * 16)
        if next == zoomGoal { link.invalidate(); zoomLink = nil }
        screen.geometry.zoom(to: next, around: screen.geometry.view(pointer))
    }

    // MARK: Speech

    private func speak(_ isOn: Bool, isOrder: Bool) {
        guard let speech, isOn != wantsSpeech else { return }
        // The other key does not end what this one started.
        guard isOn || isOrder == self.isOrder else { return }
        (wantsSpeech, self.isOrder) = (isOn, isOrder)
        if isOn, isOrder { run = newRun() }
        if isOrder { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
        let status = speech(isOn ? "start" : "stop")
        // The microphone needs a moment, and until then the dictation still says that it is ready. That is not its end.
        guard isOn, status["phase"] as? String != "ready" || status["result"] != nil else { return }
        speechChanged(status)
    }

    /// The words are typed on the Mac or carried out after the key is let go.
    func speechChanged(_ status: [String: Any]) {
        let phase = status["phase"] as? String
        // The key can be let go before the microphone is on.
        if phase == "listening", !wantsSpeech { _ = speech?("stop"); return }
        keyboard.isListening = phase == "listening" && !isOrder
        styleTalkButton(isOn: phase == "listening" && isOrder)
        if isOrder ? hasAnswer : hasPicture, let result = status["result"] as? [String: Any], let text = result["text"] as? String {
            _ = speech?("placed")
            if isOrder { carryOut(text) } else { control(["type": "text", "text": text]) }
        }
        // Dictation lets the phone sleep again when it is done.
        if phase == "ready" { UIApplication.shared.isIdleTimerDisabled = hasPicture }
        // Someone else ended it, for example a phone call.
        if phase == "ready" || phase == "missing" { wantsSpeech = false }
        let live = status["live"] as? String ?? ""
        if isOrder { hear(phase, live, status["error"] as? String); return }
        let text: String? = switch phase {
        case "listening": live.isEmpty ? "Listening…" : live
        case "working": live.isEmpty ? "Writing…" : live
        case "missing" where status["error"] == nil, "downloading" where wantsSpeech: "Get the speech model first, with the microphone in the chat."
        default: status["error"] as? String
        }
        let isBusy = phase == "listening" || phase == "working"
        if let text { note(text, stays: isBusy) } else if spoken.text == nil || !isNoted { hideNote() }
    }

    /// The conversation over the picture follows an order from the first word.
    private func hear(_ phase: String?, _ live: String, _ error: String?) {
        switch phase {
        case "listening", "working":
            clearing?.cancel()
            card.hear(live.isEmpty ? phase == "working" ? "One moment…" : "Listening…" : live, isLive: true)
            // Easy steps begin while the person still speaks. While the AI works or waits, the words are for it.
            if phase == "listening", !live.isEmpty, isFree { run.hear(live) }
        case "missing", "downloading": fail(error ?? "Get the speech model first, with the microphone in the chat.")
        default:
            if let error { fail(error == "No speech was heard." ? "I didn’t hear anything. Say it again." : error) } else if card.isLive { card.hear("") }
        }
    }

    private var isNoted = false

    /// A few words over the picture.
    private func note(_ text: String, stays: Bool = false) {
        (spoken.text, spoken.isHidden, isNoted) = (text, false, !stays)
        placeNotes()
        guard !stays else { return }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            if let self, spoken.text == text, isNoted { hideNote() }
        }
    }

    private func hideNote() { (spoken.text, spoken.isHidden, isNoted) = (nil, true, false) }

    // MARK: Orders

    func carryOut(_ heard: String) {
        let heard = heard.trimmingCharacters(in: .whitespacesAndNewlines), order = SpokenOrder(heard)
        card.hear(heard)
        guard passwordField == nil else {
            // Nothing that is said now may reach the AI: it could be the password.
            card.hear("")
            run = newRun()
            if SpokenOrder.isCancel(heard) { cancelPassword(); return }
            if order == .stop { goesOnLater = false }
            showPassword(order == .stop ? "The AI stays stopped. Your Mac still asks for its password. Say “cancel” to close that." : "Your Mac asks for its password. Type it, don’t say it. Or say “cancel”.")
            return
        }
        if run.hasBegun || isFree && isLong(heard, order) { finish(heard); return }
        switch order {
        case .unclear: fail("I didn’t get that. Say it again.")
        case .stop:
            guard assistant.isWorking else { reply("Nothing is running."); return }
            tell(.stop)
        case .goOn: if isPaused { goOn() } else { ask(heard) }
        case .ask, .go, .search: ask(heard)
        case .scroll(let x, let y):
            reply("Scrolling \(Self.direction(x, y)).")
            Task { await roll(x, y) }
        case .key(let code, let flags, let times):
            reply("Pressed.")
            for _ in 0 ..< times { shortcut(code, flags) }
        case .type(let text):
            reply("Typed.")
            control(["type": "text", "text": text])
        case .click(nil, let right, let clicks):
            reply("Clicked.")
            for click in 1 ... clicks { for isDown in [true, false] { press(isDown, right: right, clicks: click) } }
        case .click(let name?, let right, let clicks): find(heard, ["action": "click", "name": name, "right": right, "clicks": clicks])
        case .open(let name): find(heard, ["action": "open", "name": name])
        }
    }

    /// The Mac looks for the name itself. The AI gets the order when the Mac does not find it, or has an older helper.
    private func find(_ heard: String, _ order: [String: Any]) {
        guard canName, canControl else { ask(heard); return }
        let name = order["name"] as? String ?? "", isApp = order["action"] as? String == "open"
        reply(isApp ? "Opening “\(name)”…" : "Looking for “\(name)”…")
        askMac(order) { [weak self] answer in
            switch answer {
            case .done: self?.reply(isApp ? "Opened “\(name)”." : "Clicked “\(name)”.")
            case .notFound: self?.ask(heard)
            case .silent: self?.fail(Self.silence)
            }
        }
    }

    /// It may still happen on the Mac, so the AI must not do it a second time.
    private static let silence = "The Mac did not answer. Look before you try again."

    private func askMac(_ order: [String: Any], as type: String = "named", _ answered: @escaping (MacAnswer) -> Void) {
        lastName += 1
        let id = lastName
        waiting[id] = answered
        control(order.merging(["type": type, "id": id]) { $1 })
        Task { [weak self] in
            // A slow page has 5 seconds on the Mac.
            try? await Task.sleep(for: .seconds(8))
            self?.waiting.removeValue(forKey: id)?(.silent)
        }
    }

    private static func direction(_ x: Double, _ y: Double) -> String { y > 0 ? "down" : y < 0 ? "up" : x > 0 ? "right" : "left" }

    /// The Mac takes a limited distance at once, and small steps look like a hand.
    private func roll(_ x: Double, _ y: Double) async {
        let steps = max(6, Int((max(abs(x), abs(y)) / 3000).rounded(.up)))
        for step in 0 ..< steps {
            if step > 0 { try? await Task.sleep(for: .milliseconds(16)) }
            control(["type": "scroll", "dx": -x / Double(steps), "dy": -y / Double(steps)])
        }
    }

    // MARK: Orders with several steps

    /// The Mac belongs to the person now, so their words can move it.
    private var isFree: Bool { canGo && canControl && !isLocked && !isPaused && !assistant.isWorking && assistant.question == nil && passwordField == nil }

    /// Everything that is more than one of the short orders with fixed words.
    private func isLong(_ heard: String, _ order: SpokenOrder) -> Bool {
        switch order {
        case .go, .search: true
        case .stop, .goOn, .unclear: false
        case .ask: SpokenPlan(heard).parts.count > 1 && SpokenPlan(heard).parts.first.map { if case .ask = SpokenOrder($0) { false } else { true } } == true || read != nil && SpokenGuess.mayHelp(heard)
        default: SpokenPlan(heard).parts.count > 1
        }
    }

    private func newRun() -> OrderRun { OrderRun(read: read) { [weak self] order, isFollowing in await self?.carry(order, isFollowing: isFollowing) ?? .silent } }

    private func finish(_ heard: String) {
        let run = run
        self.run = newRun()
        Task {
            let ending = await run.finish(heard)
            guard !isClosed else { return }
            switch ending {
            case .done(let deeds): reply(deeds.last.map { $0.prefix(1).uppercased() + $0.dropFirst() + "." } ?? "Done.")
            case .ask(let deeds):
                // The AI sees the window as it is now. This tells it which part of the order led there.
                ask(deeds.isEmpty ? heard : heard + "\n\n(Already done: \(deeds.joined(separator: ", ")). Only the rest is left.)", shown: heard)
            case .silent: fail(Self.silence)
            }
        }
    }

    private func answer(_ order: [String: Any]) async -> MacAnswer { await withCheckedContinuation { done in askMac(order) { done.resume(returning: $0) } } }

    /// One step of a longer order. It ends when the next one can follow.
    private func carry(_ order: SpokenOrder, isFollowing: Bool) async -> OrderRun.Outcome {
        func outcome(_ answer: MacAnswer, _ deed: String) -> OrderRun.Outcome {
            switch answer {
            case .done: .done(deed)
            case .notFound: .notFound
            case .silent: .silent
            }
        }
        func open(_ page: URL, _ deed: String) async -> OrderRun.Outcome { outcome(await answer(["action": "go", "address": page.absoluteString]), deed) }
        switch order {
        case .go(let page):
            reply("Opening \(SpokenSite.name(page))…")
            return await open(page, "opened \(SpokenSite.name(page))")
        case .search(let words, let isWeb):
            var site = ""
            if !isWeb {
                // “Search for Dana” means the web in a browser, but the mails in Mail. There the AI looks for the field.
                switch await answer(["action": "site"]) {
                case .done(let message): site = message["site"] as? String ?? ""
                case .notFound: return .notFound
                case .silent: return .silent
                }
            }
            guard let page = SpokenSite.search(words, on: site) else { return .notFound }
            reply("Searching for “\(words)”…")
            return await open(page, "searched \(SpokenSite.name(page)) for “\(words)”")
        case .open(let name):
            reply("Opening “\(name)”…")
            let opened = await answer(["action": "open", "name": name])
            if case .notFound = opened, let page = SpokenSite.address(name) { return await open(page, "opened \(SpokenSite.name(page))") }
            return outcome(opened, "opened \(name)")
        case .click(let name?, let right, let clicks):
            reply("Looking for “\(name)”…")
            return outcome(await answer(["action": "click", "name": name, "right": right, "clicks": clicks, "patience": isFollowing ? 2.5 : 0]), "clicked “\(name)”")
        case .click(nil, let right, let clicks):
            for click in 1 ... clicks { for isDown in [true, false] { press(isDown, right: right, clicks: click) } }
            await settle(400)
            return .done("clicked where the pointer is")
        case .scroll(let x, let y):
            reply("Scrolling \(Self.direction(x, y)).")
            await roll(x, y)
            await settle(200)
            return .done("scrolled \(Self.direction(x, y))")
        case .key(let code, let flags, let times):
            for _ in 0 ..< times { shortcut(code, flags) }
            await settle(code == 36 ? 700 : 300)
            return .done(nil)
        case .type(let text):
            control(["type": "text", "text": text])
            await settle(200)
            return .done("typed “\(text)”")
        case .stop, .goOn, .unclear, .ask: return .notFound
        }
    }

    private func settle(_ milliseconds: Int) async { try? await Task.sleep(for: .milliseconds(milliseconds)) }

    private static let mac = "Mac"
    private var clearing: Task<Void, Never>?

    /// What came of an order without the AI. While the AI works or waits, its own line stays.
    private func reply(_ text: String) {
        guard !assistant.isWorking, !isPaused else { return }
        card.show(.done(text), name: Self.mac)
        clear(after: 5)
    }

    private func fail(_ text: String) {
        if assistant.isWorking || isPaused { card.hear(text) } else { card.hear(""); card.show(.failed(text), name: Self.mac); clear(after: 6) }
    }

    /// The conversation leaves the picture when there is nothing more to read.
    private func clear(after seconds: Double) {
        clearing?.cancel()
        clearing = Task { [weak self] in
            guard (try? await Task.sleep(for: .seconds(seconds))) != nil, let self, !card.isLive else { return }
            card.clear()
        }
    }

    private func ask(_ text: String, shown: String? = nil) {
        guard let assist else { return }
        clearing?.cancel()
        card.hear(shown ?? text)
        (isPaused, hasOrdered) = (false, true)
        assistant.problem = ""
        assist(.ask(text))
        card.show(.working(""), name: assistant.name)
    }

    private func goOn() { ask("Continue. I used the Mac in the meantime, so look at the window again first.", shown: "Continue") }

    private func tell(_ order: AssistantOrder) {
        if order == .stop { isPaused = true }
        assist?(order)
        if order == .stop { showAssistant() }
    }

    // MARK: Password of the Mac

    private func passwordChanged(_ takesText: Bool?) {
        let before = passwordField
        passwordField = takesText
        guard let takesText else {
            prompt?.dismiss(animated: true)
            if isCancelling {
                isCancelling = false
                card.show(.done("Cancelled. The AI does not go on."), name: Self.mac)
                clear(after: 5)
            } else if goesOnLater {
                goesOnLater = false
                ask("Continue. macOS asked me for something on this Mac, and that window is closed now. Look at the window again first. If I cancelled it or it failed, stop and say so, and do not start it again.", shown: "Continue")
            } else if before != nil { card.clear() }
            return
        }
        clearing?.cancel()
        holdAssistant()
        showPassword()
        if takesText, before != true { askForPassword() }
    }

    /// It must not click around while the person types their password.
    private func holdAssistant() {
        guard assistant.isWorking, !isPaused, assistant.isOnScreen || hasOrdered else { return }
        goesOnLater = true
        assist?(.stop)
    }

    private func showPassword(_ note: String = "") { card.show(.password(takesText: passwordField == true, note: note), name: Self.mac) }

    /// The password goes to the Mac over SSH and nowhere else. The phone does not keep it.
    private func askForPassword() {
        guard passwordField == true, prompt == nil, presentedViewController == nil, viewIfLoaded?.window != nil else { return }
        let alert = UIAlertController(title: "Your Mac asks for its password", message: (passwordReason.isEmpty ? "" : "The Mac says:\n\(passwordReason)\n\n") + "What you type goes straight to \(name), not to the AI." + (goesOnLater ? " The AI has stopped and goes on afterwards." : ""), preferredStyle: .alert)
        alert.addTextField {
            $0.isSecureTextEntry = true
            $0.textContentType = .password
            $0.placeholder = "Password"
        }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in self?.cancelPassword() })
        let enter = UIAlertAction(title: "Enter", style: .default) { [weak self, weak alert] _ in
            let field = alert?.textFields?.first
            self?.enter(password: field?.text ?? "")
            field?.text = nil
        }
        alert.addAction(enter)
        alert.addAction(UIAlertAction(title: "Look at the Mac first", style: .default))
        alert.preferredAction = enter
        prompt = alert
        present(alert, animated: true)
    }

    /// Closes the window on the Mac as its own Cancel button does. What the AI wanted there is over then.
    private func cancelPassword() {
        guard passwordField != nil else { return }
        guard hasAnswer else { showPassword("The Mac is not connected yet. Try again in a moment."); return }
        (goesOnLater, isCancelling) = (false, true)
        showPassword("Cancelling…")
        askMac(["cancel": true], as: "password") { [weak self] answer in
            Task { [weak self] in
                if case .done = answer { try? await Task.sleep(for: .seconds(2)) }
                guard let self, passwordField != nil, isCancelling else { return }
                isCancelling = false
                showPassword("That did not work. Click Cancel in the picture.")
            }
        }
    }

    func enter(password: String) {
        guard !password.isEmpty, passwordField != nil else { return }
        guard hasAnswer else { showPassword("The Mac is not connected yet. Try again in a moment."); return }
        showPassword("Checking…")
        askMac(["text": password], as: "password") { [weak self] answer in
            guard let self, passwordField != nil else { return }
            guard case .done = answer else { showPassword("The Mac did not take it here. Click into its password field and type it with the keyboard."); return }
            Task { [weak self] in
                // macOS closes its window when the password was right.
                try? await Task.sleep(for: .seconds(4))
                guard let self, passwordField != nil else { return }
                showPassword("That did not work. Check the password and try again.")
            }
        }
    }

    // MARK: AI

    func assistantChanged(_ next: Assistant) {
        guard !isClosed, next != assistant else { return }
        let before = assistant
        assistant = next
        // A new turn that the person started in another way, for example on the computer.
        if next.isWorking, !before.isWorking { isPaused = false }
        if passwordField != nil, next.isWorking, !before.isWorking || !goesOnLater { holdAssistant() }
        showAssistant(finished: before.isWorking && !next.isWorking)
    }

    private func showAssistant(finished: Bool = false) {
        guard passwordField == nil else { showPassword(); return }
        let state: AssistantCard.State
        if !assistant.problem.isEmpty { state = .failed(assistant.problem) }
        else if let question = assistant.question { state = .asking(question) }
        else if isPaused { state = .paused }
        else if assistant.isWorking { state = assistant.isOnScreen || hasOrdered ? .working(assistant.text) : .hidden }
        else if finished, hasOrdered || card.state != .hidden { state = .done(assistant.text) }
        else if case .done = card.state, card.name != Self.mac { state = .done(assistant.text) }
        else { return }
        if finished { hasOrdered = false }
        guard state != card.state || assistant.name != card.name else { return }
        clearing?.cancel()
        card.show(state, name: assistant.name)
        // A question from the AI waits for the next order. Longer answers get more time.
        guard case .done(let answer) = state, !answer.contains("?") else { return }
        clear(after: max(12, Double(answer.count) / 12))
    }
}
