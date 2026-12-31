import UIKit

/// A small conversation over the Mac's picture: what the person said, live while they speak, and what the Mac or the AI makes of it.
/// The person can answer the AI here, stop it or let it go on.
final class AssistantCard: UIView {
    enum State: Equatable {
        case hidden, working(String), asking(Assistant.Question), password(takesText: Bool, note: String), paused, done(String), failed(String)
    }

    var onOrder: ((AssistantOrder) -> Void)?
    var onContinue: (() -> Void)?
    var onPassword: (() -> Void)?
    var onCancel: (() -> Void)?
    var onChat: (() -> Void)?
    /// Its size changed, or it was closed.
    var onChange: (() -> Void)?

    private(set) var state = State.hidden
    /// Who the lower part is from.
    private(set) var name = ""
    /// What the person said last.
    private(set) var heard = ""
    private(set) var isLive = false
    private let title = UILabel(), words = UILabel(), spinner = UIActivityIndicatorView(style: .medium)
    private let you = UILabel(), said = UILabel(), wave = UIImageView(image: UIImage(systemName: "waveform", withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .semibold)))
    private let rows = UIStackView(), above = UIStackView(), head = UIStackView(), buttons = UIStackView()
    private lazy var close = button("xmark", "Close") { [weak self] in self?.clear() }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = UIColor(white: 0.1, alpha: 0.94)
        layer.cornerRadius = 16
        layer.borderWidth = 1
        layer.borderColor = UIColor(white: 1, alpha: 0.12).cgColor
        isHidden = true
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = ScreenStyle.quiet
        title.setContentHuggingPriority(.init(1), for: .horizontal)
        words.font = .systemFont(ofSize: 15)
        words.textColor = ScreenStyle.text
        you.text = "You"
        you.font = .systemFont(ofSize: 15, weight: .semibold)
        you.textColor = ScreenStyle.quiet
        said.font = .systemFont(ofSize: 15)
        said.numberOfLines = 4
        wave.tintColor = ScreenStyle.accent
        for item in [title, words, said, you] { item.setContentCompressionResistancePriority(.required, for: .vertical) }
        for item in [you, wave] {
            item.setContentHuggingPriority(.required, for: .horizontal)
            item.setContentCompressionResistancePriority(.required, for: .horizontal)
        }
        for item in [wave, you, said] { above.addArrangedSubview(item) }
        above.alignment = .top
        above.spacing = 8
        spinner.transform = CGAffineTransform(scaleX: 0.8, y: 0.8)
        for item in [spinner, title, close] { head.addArrangedSubview(item) }
        head.alignment = .center
        head.spacing = 6
        buttons.distribution = .fillEqually
        buttons.spacing = 8
        rows.axis = .vertical
        rows.spacing = 8
        for item in [above, head, words, buttons] { rows.addArrangedSubview(item) }
        rows.isLayoutMarginsRelativeArrangement = true
        rows.insetsLayoutMarginsFromSafeArea = false
        rows.directionalLayoutMargins = .init(top: 8, leading: 14, bottom: 12, trailing: 10)
        rows.translatesAutoresizingMaskIntoConstraints = false
        for item in [above, head, words, buttons] { item.isHidden = true }
        addSubview(rows)
        let bottom = rows.bottomAnchor.constraint(equalTo: bottomAnchor)
        bottom.priority = .defaultHigh
        NSLayoutConstraint.activate([
            rows.topAnchor.constraint(equalTo: topAnchor), rows.leadingAnchor.constraint(equalTo: leadingAnchor), rows.trailingAnchor.constraint(equalTo: trailingAnchor), bottom
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private func button(_ symbol: String, _ label: String, _ action: @escaping () -> Void) -> UIButton {
        var style = UIButton.Configuration.plain()
        style.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold))
        style.baseForegroundColor = ScreenStyle.quiet
        let button = UIButton(configuration: style, primaryAction: UIAction { _ in action() })
        button.accessibilityLabel = label
        button.widthAnchor.constraint(equalToConstant: 44).isActive = true
        button.heightAnchor.constraint(equalToConstant: 32).isActive = true
        return button
    }

    private func choice(_ text: String, isMain: Bool, _ action: @escaping () -> Void) -> UIButton {
        var style = isMain ? UIButton.Configuration.filled() : .gray()
        style.title = text
        style.cornerStyle = .capsule
        style.baseForegroundColor = isMain ? .black : ScreenStyle.text
        if isMain { style.baseBackgroundColor = ScreenStyle.accent }
        return UIButton(configuration: style, primaryAction: UIAction { _ in action() })
    }

    /// The words appear while the person still speaks. Of a long order, the end counts.
    func hear(_ text: String, isLive: Bool = false) {
        guard text != heard || isLive != self.isLive else { return }
        (heard, self.isLive) = (text, isLive)
        said.text = text.count > 160 ? "…" + text.suffix(159) : text
        said.textColor = isLive ? ScreenStyle.accent : ScreenStyle.text
        (above.isHidden, wave.isHidden, you.isHidden) = (text.isEmpty, !isLive, isLive)
        if isLive { wave.addSymbolEffect(.variableColor.iterative) } else { wave.removeAllSymbolEffects() }
        isHidden = state == .hidden && text.isEmpty
        onChange?()
    }

    /// The labels need their width first, or a second line is not counted.
    func height(for width: CGFloat) -> CGFloat {
        let room = width - rows.directionalLayoutMargins.leading - rows.directionalLayoutMargins.trailing
        words.preferredMaxLayoutWidth = room
        said.preferredMaxLayoutWidth = room - above.spacing - (isLive ? wave : you).intrinsicContentSize.width
        return systemLayoutSizeFitting(CGSize(width: width, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height.rounded(.up)
    }

    /// Measuring leaves the rows where they were, so they need a new layout even if the size stays the same.
    func place(_ frame: CGRect) {
        self.frame = frame
        for view in [self, rows, above, head, buttons] { view.setNeedsLayout() }
        layoutIfNeeded()
    }

    func clear() {
        hear("")
        show(.hidden, name: "")
    }

    func show(_ next: State, name: String) {
        guard next != state || name != self.name else { return }
        let wasAsking = if case .asking = state { true } else { false }
        let wasPassword = if case .password = state { true } else { false }
        (state, self.name) = (next, name)
        isHidden = next == .hidden && heard.isEmpty
        (head.isHidden, words.isHidden) = (next == .hidden, next == .hidden)
        buttons.arrangedSubviews.forEach { $0.removeFromSuperview() }
        var isWorking = false, text = "", choices: [UIButton] = []
        words.textColor = ScreenStyle.text
        words.numberOfLines = 6
        switch next {
        case .hidden: break
        case .working(let step):
            (isWorking, text) = (true, step.isEmpty ? "Thinking…" : step)
            choices = [choice("Stop", isMain: false) { [weak self] in self?.onOrder?(.stop) }]
        case .asking(let question):
            // The whole question has to be readable before someone says yes.
            (text, words.numberOfLines) = (question.text, 0)
            choices = question.isShort ? [
                choice("Decline", isMain: false) { [weak self] in self?.answer(question, false) },
                choice("Allow once", isMain: true) { [weak self] in self?.answer(question, true) }
            ] : [choice("Open the chat to answer", isMain: true) { [weak self] in self?.onChat?() }]
            if !wasAsking { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
        case .password(let takesText, let note):
            text = !note.isEmpty ? note : takesText ? "It asks for its password. The AI does nothing until that is done." : "It asks something that only you can answer. Answer it in the picture."
            choices = [choice("Cancel", isMain: false) { [weak self] in self?.onCancel?() }] + (takesText ? [choice("Type the password", isMain: true) { [weak self] in self?.onPassword?() }] : [])
            if !wasPassword { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
        case .paused:
            text = "Paused. The Mac is yours."
            choices = [choice("Continue", isMain: true) { [weak self] in self?.onContinue?() }]
        case .done(let answer): text = answer.isEmpty ? "Done." : answer
        case .failed(let reason): (text, words.textColor) = (reason, .systemOrange)
        }
        title.text = switch next {
        case .asking: "\(name) needs your approval"
        case .password: "Your Mac needs you"
        default: name
        }
        words.text = text
        isWorking ? spinner.startAnimating() : spinner.stopAnimating()
        close.isHidden = isWorking || { if case .asking = next { true } else { false } }()
        choices.forEach(buttons.addArrangedSubview)
        buttons.isHidden = choices.isEmpty
        onChange?()
    }

    private func answer(_ question: Assistant.Question, _ isAllowed: Bool) {
        // One question gets one answer.
        buttons.arrangedSubviews.forEach { ($0 as? UIButton)?.isEnabled = false }
        onOrder?(.answer(question.id, isAllowed: isAllowed))
    }
}
