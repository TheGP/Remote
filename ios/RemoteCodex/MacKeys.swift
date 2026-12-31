import Foundation

/// The keys of a Mac keyboard, by the codes that macOS uses for them.
struct MacKey: Equatable {
    struct Flags: OptionSet, Hashable {
        let rawValue: Int
        static let shift = Flags(rawValue: 0x20000), control = Flags(rawValue: 0x40000), option = Flags(rawValue: 0x80000)
        static let command = Flags(rawValue: 0x100000), function = Flags(rawValue: 0x800000)
    }

    enum Kind: Equatable {
        /// Types a character, or its second one with shift.
        case character(String, shifted: String)
        case press
        case modifier(Flags)
        case capsLock
        /// Several keys at once, such as Copy.
        case shortcut(Flags)
        case speak
    }

    var label: String
    var kind: Kind
    var code = 0
    var width = 1.0
    var symbol: String?
    /// Read out by VoiceOver when the label is only a sign.
    var name: String?

    var repeats: Bool {
        switch kind {
        case .character: true
        case .press: [51, 117, 123, 124, 125, 126, 116, 121].contains(code)
        default: false
        }
    }
}

enum KeyboardPage: String, CaseIterable {
    case laptop = "Laptop", letters = "ABC", numbers = "123", pad = "Num", mac = "Mac"

    static func pages(width: CGFloat) -> [KeyboardPage] { width >= 560 ? allCases : allCases.filter { $0 != .laptop } }

    var rows: [[MacKey]] { Self.table[self] ?? [] }

    private static let codes: [Character: Int] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33,
        "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50
    ]
    private static let shifted: [Character: Character] = Dictionary(uniqueKeysWithValues: zip("1234567890-=[]\\;',./`", "!@#$%^&*()_+{}|:\"<>?~"))

    /// The key with this letter or sign.
    static func code(_ sign: String) -> Int? { sign.first.flatMap { codes[$0] } }

    private static func characters(_ text: String) -> [MacKey] {
        text.map { sign in
            if let code = codes[sign] {
                let second = shifted[sign].map(String.init) ?? sign.uppercased()
                return MacKey(label: String(sign), kind: .character(String(sign), shifted: second), code: code)
            }
            // A sign that needs shift on the Mac still has its own key here.
            let base = shifted.first { $0.value == sign }?.key
            return MacKey(label: String(sign), kind: .character(String(sign), shifted: String(sign)), code: base.flatMap { codes[$0] } ?? 0)
        }
    }

    /// A number pad types the same with and without shift.
    private static func plain(_ text: String) -> [MacKey] {
        characters(text).map { key in
            var key = key
            key.kind = .character(key.label, shifted: key.label)
            return key
        }
    }

    private static func press(_ label: String, _ code: Int, _ width: Double = 1, _ symbol: String? = nil, _ name: String? = nil) -> MacKey {
        MacKey(label: label, kind: .press, code: code, width: width, symbol: symbol, name: name)
    }
    private static func shortcut(_ label: String, _ code: Int, _ flags: MacKey.Flags) -> MacKey { MacKey(label: label, kind: .shortcut(flags), code: code) }
    private static func shift(_ width: Double) -> MacKey { MacKey(label: "shift", kind: .modifier(.shift), code: 56, width: width, symbol: "shift") }
    private static func command(_ width: Double = 1) -> MacKey { MacKey(label: "⌘", kind: .modifier(.command), code: 55, width: width, name: "Command") }
    private static func option(_ width: Double = 1) -> MacKey { MacKey(label: "⌥", kind: .modifier(.option), code: 58, width: width, name: "Option") }
    private static func control(_ width: Double = 1) -> MacKey { MacKey(label: "⌃", kind: .modifier(.control), code: 59, width: width, name: "Control") }
    private static let function = MacKey(label: "fn", kind: .modifier(.function), code: 63, name: "Function")
    private static let speak = MacKey(label: "Speak", kind: .speak, symbol: "mic", name: "Hold to dictate")
    private static func delete(_ width: Double) -> MacKey { press("delete", 51, width, "delete.left") }
    private static func enter(_ width: Double) -> MacKey { press("return", 36, width, "return") }
    private static func space(_ width: Double) -> MacKey { MacKey(label: "", kind: .character(" ", shifted: " "), code: 49, width: width, name: "Space") }
    private static let arrows = [press("←", 123, 1, "arrowtriangle.left", "Left"), press("↑", 126, 1, "arrowtriangle.up", "Up"),
                                 press("↓", 125, 1, "arrowtriangle.down", "Down"), press("→", 124, 1, "arrowtriangle.right", "Right")]
    private static let bottom = [press("esc", 53, 1.2), command(1.2), speak, space(3.6), press("tab", 48, 1.2), enter(1.8)]

    private static let table: [KeyboardPage: [[MacKey]]] = [
        .laptop: [
            [press("esc", 53, 1.5)] + zip(1 ... 12, [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111]).map { press("F\($0)", $1) },
            characters("`1234567890-=") + [delete(1.5)],
            [press("tab", 48, 1.5)] + characters("qwertyuiop[]\\"),
            [MacKey(label: "caps", kind: .capsLock, width: 1.75, name: "Caps lock")] + characters("asdfghjkl;'") + [enter(1.75)],
            [shift(2.25)] + characters("zxcvbnm,./") + [shift(2.25)],
            [function, control(), option(), command(1.25), speak, space(4), command(1.25)] + arrows
        ],
        .letters: [characters("qwertyuiop"), characters("asdfghjkl"), [shift(1.4)] + characters("zxcvbnm") + [delete(1.4)], bottom],
        .numbers: [characters("1234567890"), characters("-/:;()$&@\""), characters("[]{}#%^*+="), characters("_\\|~<>.,?!'"), bottom],
        .pad: [
            plain("789") + [delete(1)], plain("456") + [press("tab", 48)], plain("123-"), plain("0.,") + [enter(1)]
        ],
        .mac: [
            [press("esc", 53), shortcut("Undo", 6, .command), shortcut("Copy", 8, .command), shortcut("Paste", 9, .command), press("home", 115), press("pg up", 116),
             shortcut("Mission Control", 126, [.control, .function])],
            [press("tab", 48), shortcut("Redo", 6, [.command, .shift]), shortcut("Cut", 7, .command), shortcut("Select all", 0, .command), press("end", 119), press("pg dn", 121),
             press("⌦", 117, 1, "delete.right", "Forward delete")],
            [speak, shortcut("Find", 3, .command), shortcut("Save", 1, .command), shortcut("New tab", 17, .command), shortcut("Close", 13, .command), shortcut("Spotlight", 49, .command), arrows[1]],
            [control(), option(), shift(1), command(), arrows[0], arrows[2], arrows[3]]
        ]
    ]
}

/// Works out what to send for each key, and which modifiers are on. Tap a modifier for the next key only, tap it twice to keep it on, or hold it.
struct KeyboardState {
    enum Latch { case next, on }
    private(set) var held: MacKey.Flags = []
    private(set) var latches: [MacKey.Flags: Latch] = [:]
    private(set) var isCapsLocked = false
    private var usedWhileHeld: MacKey.Flags = []
    /// Keys that are down on the Mac. They go up again even when the modifiers changed meanwhile.
    private var pressed: Set<Int> = []

    var flags: MacKey.Flags { latches.keys.reduce(held) { $0.union($1) } }

    static func key(_ code: Int, _ down: Bool, _ flags: MacKey.Flags) -> [String: Any] { ["type": "key", "code": code, "down": down, "flags": flags.rawValue] }

    /// macOS marks arrows and page keys with fn itself.
    private func full(_ code: Int) -> MacKey.Flags { [115, 116, 117, 119, 121, 123, 124, 125, 126].contains(code) ? flags.union(.function) : flags }

    mutating func down(_ key: MacKey, isRepeat: Bool = false) -> [[String: Any]] {
        switch key.kind {
        case .modifier(let flag):
            let was = latches[flag]
            held.insert(flag)
            usedWhileHeld.remove(flag)
            // A latched modifier is already down on the Mac.
            return was == nil ? [Self.key(key.code, true, flags)] : []
        case .character(let plain, let shifted):
            usedWhileHeld.formUnion(held)
            if flags.isDisjoint(with: [.command, .control, .option]) {
                let isLetter = plain.first?.isLetter == true
                return [["type": "text", "text": flags.contains(.shift) != (isLetter && isCapsLocked) ? shifted : plain]] + (isRepeat ? [] : next())
            }
            pressed.insert(key.code)
            return [Self.key(key.code, true, flags)]
        case .press:
            usedWhileHeld.formUnion(held)
            pressed.insert(key.code)
            return [Self.key(key.code, true, full(key.code))]
        case .shortcut(let own):
            return [Self.key(key.code, true, own), Self.key(key.code, false, own)]
        case .capsLock:
            isCapsLocked.toggle()
            return []
        case .speak: return []
        }
    }

    mutating func up(_ key: MacKey) -> [[String: Any]] {
        switch key.kind {
        case .modifier(let flag):
            held.remove(flag)
            if usedWhileHeld.contains(flag) { latches[flag] = nil } else {
                latches[flag] = switch latches[flag] { case nil: .next; case .next: .on; case .on: nil }
            }
            return latches[flag] == nil ? [Self.key(key.code, false, flags)] : []
        case .character, .press:
            guard pressed.remove(key.code) != nil else { return [] }
            return [Self.key(key.code, false, key.kind == .press ? full(key.code) : flags)] + next()
        default: return []
        }
    }

    /// Lets go of the modifiers that were meant for one key.
    private mutating func next() -> [[String: Any]] {
        let done = latches.filter { $0.value == .next }.keys.sorted { $0.rawValue < $1.rawValue }
        return done.map { flag in
            latches[flag] = nil
            return Self.key(Self.code(flag), false, flags)
        }
    }

    mutating func releaseAll() -> [[String: Any]] {
        let on = flags
        (held, latches) = ([], [:])
        defer { pressed = [] }
        return pressed.sorted().map { Self.key($0, false, []) } + [MacKey.Flags.shift, .control, .option, .command, .function].filter(on.contains).map { Self.key(Self.code($0), false, []) }
    }

    private static func code(_ flag: MacKey.Flags) -> Int {
        switch flag { case .shift: 56; case .control: 59; case .option: 58; case .command: 55; default: 63 }
    }
}
