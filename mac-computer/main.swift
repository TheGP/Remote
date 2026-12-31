import AppKit
import ApplicationServices

// Runs NVIDIA NOCA's computer service, which Claude Code uses to see and control this Mac.
// macOS gives its two permissions to an app with a name, and a program that this app starts uses the app's permissions.
//   --run <program>  asks for what is missing, waits for it, and then runs the service.
//   --check          says with its exit code whether both permissions are there.

let arguments = Array(CommandLine.arguments.dropFirst())
func isAllowed() -> Bool { CGPreflightScreenCaptureAccess() && AXIsProcessTrusted() }

final class Runner {
    private let service = Process()
    private let program: String
    private let desk = Desk(FileManager.default.homeDirectoryForCurrentUser.appending(path: ".local/share/noca-computer/run/hand.sock").path)
    private var signals: [DispatchSourceSignal] = []

    init(_ program: String) { self.program = program }

    func run() {
        for number in [SIGTERM, SIGINT] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { [self] in
                guard service.isRunning else { exit(0) }
                service.terminate()
            }
            source.resume()
            signals.append(source)
        }
        guard !isAllowed() else { start(); return }
        // Both put this app in the lists of System Settings, where only the switch is left.
        if !CGPreflightScreenCaptureAccess() { CGRequestScreenCaptureAccess() }
        if !AXIsProcessTrusted() { AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) }
        print("Waiting for the permissions.")
        wait()
    }

    /// A running program does not notice a new screen permission, so a fresh one looks each time.
    private func wait() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [self] in
            let check = Process()
            check.executableURL = Bundle.main.executableURL
            check.arguments = ["--check"]
            check.terminationHandler = { check in DispatchQueue.main.async { check.terminationStatus == 0 ? self.start() : self.wait() } }
            do { try check.run() } catch { wait() }
        }
    }

    private func start() {
        desk.listen()
        service.executableURL = URL(filePath: program)
        // The launch agent starts everything again.
        service.terminationHandler = { exit($0.terminationReason == .exit ? $0.terminationStatus : 1) }
        do { try service.run() } catch {
            print("The service could not start: \(error.localizedDescription)")
            exit(1)
        }
    }
}

setvbuf(stdout, nil, _IOLBF, 0)
switch arguments.first {
case "--check": exit(isAllowed() ? 0 : 1)
case "--run" where arguments.count == 2:
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let runner = Runner(arguments[1])
    runner.run()
    app.run()
default:
    print("Usage: RemoteCodexComputer --run <program> | --check")
    exit(1)
}
