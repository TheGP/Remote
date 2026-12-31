import Foundation

/// Decides how many pictures may be on their way to the phone, and how detailed they are.
/// A slow network then shows fewer pictures instead of old ones.
struct Pace {
    static let least = 400_000, most = 12_000_000
    private(set) var bitRate = 5_000_000
    private var sent: [UInt32: Double] = [:]
    private var quickest = Double.infinity
    private var delay = 0.0
    private var changedAt = -Double.infinity

    /// Time that pictures spend waiting in line, beyond the shortest trip seen.
    private var waiting: Double { quickest.isFinite ? max(0, delay - quickest) : 0 }

    func maySend(at now: Double) -> Bool {
        guard let oldest = sent.values.min() else { return true }
        guard quickest.isFinite else { return sent.count < 8 }
        return sent.count < 90 && now - oldest < quickest + 0.2
    }

    mutating func didSend(_ number: UInt32, at now: Double) { sent[number] = now }

    /// Returns true when the picture quality should change.
    mutating func didArrive(_ number: UInt32, at now: Double) -> Bool {
        guard let start = sent.removeValue(forKey: number) else { return false }
        sent = sent.filter { $0.key > number }
        delay = now - start
        quickest = min(quickest * 1.002, delay)
        let next = waiting > 0.12 ? bitRate * 7 / 10 : waiting < 0.04 ? bitRate * 11 / 10 : bitRate
        let limited = min(Self.most, max(Self.least, next))
        guard limited != bitRate, now - changedAt > (limited < bitRate ? 0.3 : 1) else { return false }
        (bitRate, changedAt) = (limited, now)
        return true
    }
}
