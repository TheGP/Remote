import UIKit

/// The strip of the view that the fold takes up while it divides the screen.
struct Fold: Equatable {
    enum Axis: String {
        /// The fold runs top to bottom and leaves a left and a right half.
        case vertical
        /// The fold runs side to side and leaves a top and a bottom half.
        case horizontal
    }

    let axis: Axis
    let start: CGFloat
    let end: CGFloat

    init?(region: CGRect, in bounds: CGRect) {
        let strip = region.intersection(bounds)
        guard !strip.isNull, bounds.width > 0, bounds.height > 0 else { return nil }
        if strip.height >= strip.width {
            axis = .vertical
            start = strip.minX - bounds.minX
            end = strip.maxX - bounds.minX
            guard start > 0, end < bounds.width else { return nil }
        } else {
            axis = .horizontal
            start = strip.minY - bounds.minY
            end = strip.maxY - bounds.minY
            guard start > 0, end < bounds.height else { return nil }
        }
    }

    var json: String { "{\"axis\":\"\(axis.rawValue)\",\"start\":\(Double(start)),\"end\":\(Double(end))}" }
}

/// Reports the fold during layout. UIKit lays the view out again whenever its reserved regions change.
final class FoldAwareView: UIView {
    var onFold: ((Fold?) -> Void)?
    private(set) var fold: Fold?

    override func layoutSubviews() {
        super.layoutSubviews()
        #if !IOS_27_0_SDK
        var next: Fold?
        if #available(iOS 27.1, *) {
            next = reservedRegions(kind: .division).lazy.filter(\.isActive).compactMap { Fold(region: $0.frame, in: self.bounds) }.first
        }
        guard next != fold else { return }
        fold = next
        onFold?(next)
        #endif
    }
}
