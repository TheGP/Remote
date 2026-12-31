import ImageIO
import PhotosUI
import UniformTypeIdentifiers
import UserNotifications

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class MobileTools: NSObject, UIDocumentPickerDelegate, PHPickerViewControllerDelegate {
    typealias Reply = (Any?, String?) -> Void
    private var pickerReply: Reply?
    private var exportFile: URL?
    private var calls: [Int: Task<Void, Never>] = [:]
    private let account = "openrouter"
    var configured: Bool { (try? IdentityStore.data(account)) != nil }

    func cancelRequests() {
        for call in calls.values { call.cancel() }
        calls.removeAll()
    }

    func handle(_ method: String, id: Int, params: [String: Any], host: UIViewController, reply: @escaping Reply) {
        switch method {
        case "app/router":
            guard let body = params["body"] as? String, let key = try? IdentityStore.data(account) else {
                reply(nil, "Add an OpenRouter key in Settings."); return
            }
            calls[id] = Task {
                defer { if !Task.isCancelled { calls[id] = nil } }
                do {
                    let result = try await Self.router(body, key: key)
                    try Task.checkCancellation()
                    reply(result, nil)
                } catch {
                    reply(nil, "OpenRouter request failed. Check your key and connection.")
                }
            }
            return
        case "app/cancelRouter":
            if let target = params["id"] as? Int { calls.removeValue(forKey: target)?.cancel() }
            reply(nil, nil)
            return
        case "app/notifications":
            Task {
                let center = UNUserNotificationCenter.current()
                if await center.notificationSettings().authorizationStatus == .notDetermined {
                    _ = try? await center.requestAuthorization(options: [.alert, .sound])
                } else if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                    await UIApplication.shared.open(url)
                }
                reply(nil, nil)
            }
            return
        default: break
        }
        guard host.presentedViewController == nil, pickerReply == nil else {
            reply(nil, "Close the open dialog first."); return
        }
        switch method {
        case "app/routerKey":
            let alert = UIAlertController(title: "OpenRouter", message: "Titles send up to 4,000 characters of the first prompt. Workflows send your rules and the agent’s reply. Charges may apply. The key stays in this iPhone’s Keychain.", preferredStyle: .alert)
            alert.addTextField {
                $0.placeholder = self.configured ? "Replace saved key" : "API key"
                $0.isSecureTextEntry = true
            }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in reply(self.configured, nil) })
            if configured {
                alert.addAction(UIAlertAction(title: "Remove key", style: .destructive) { _ in
                    self.cancelRequests()
                    IdentityStore.delete(self.account)
                    reply(self.configured, nil)
                })
            }
            alert.addAction(UIAlertAction(title: "Save", style: .default) { [weak alert] _ in
                let key = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard (1...1024).contains(key.utf8.count), key.utf8.allSatisfy({ (33...126).contains($0) }) else {
                    reply(nil, "Enter an API key without spaces."); return
                }
                do {
                    try IdentityStore.saveData(Data(key.utf8), account: self.account)
                    reply(true, nil)
                } catch { reply(nil, "Could not save the key in Keychain.") }
            })
            host.present(alert, animated: true)
        case "app/image":
            var config = PHPickerConfiguration()
            config.filter = .images
            let picker = PHPickerViewController(configuration: config)
            picker.delegate = self
            pickerReply = reply
            host.present(picker, animated: true)
        case "app/import", "app/export":
            let picker: UIDocumentPickerViewController
            if method == "app/export" {
                guard let text = params["text"] as? String else { reply(nil, "Missing shortcut data."); return }
                let file = FileManager.default.temporaryDirectory.appendingPathComponent("remote-shortcuts.json")
                do { try Data(text.utf8).write(to: file, options: [.atomic, .completeFileProtection]) }
                catch { reply(nil, "Cannot prepare the shortcut file."); return }
                exportFile = file
                picker = UIDocumentPickerViewController(forExporting: [file], asCopy: true)
            } else {
                picker = UIDocumentPickerViewController(forOpeningContentTypes: [.json], asCopy: true)
            }
            picker.delegate = self
            pickerReply = reply
            host.present(picker, animated: true)
        default: reply(nil, "Unsupported phone action.")
        }
    }

    private func finish(_ result: Any? = nil, error: String? = nil) {
        if let exportFile { try? FileManager.default.removeItem(at: exportFile) }
        exportFile = nil
        let reply = pickerReply
        pickerReply = nil
        reply?(result, error)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish() }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if exportFile != nil { finish(true); return }
        guard let file = urls.first, let handle = try? FileHandle(forReadingFrom: file) else {
            finish(error: "Cannot read shortcuts."); return
        }
        defer { try? handle.close() }
        let limit = 2 * 1024 * 1024
        guard let data = try? handle.read(upToCount: limit + 1), data.count <= limit, let text = String(data: data, encoding: .utf8) else {
            finish(error: "Choose a JSON file up to 2 MiB."); return
        }
        finish(text)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let item = results.first?.itemProvider else { finish(); return }
        item.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { [weak self] url, _ in
            let jpeg = url.flatMap(Self.photo)
            Task { @MainActor in
                guard let jpeg else { self?.finish(error: "Cannot read this photo."); return }
                self?.finish(["name": "Photo.jpg", "size": jpeg.count, "url": "data:image/jpeg;base64," + jpeg.base64EncodedString()])
            }
        }
    }

    nonisolated static func photo(_ url: URL) -> Data? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        var dimension = 2048
        while dimension >= 64 {
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: dimension]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
                  let data = UIImage(cgImage: image).jpegData(compressionQuality: 0.85) else { return nil }
            if data.count <= 300 * 1024 { return data }
            dimension = dimension * 3 / 4
        }
        return nil
    }

    nonisolated static func router(_ body: String, key: Data) async throws -> [String: Any] {
        let payload = Data(body.utf8)
        guard payload.count <= 256000, let object = try JSONSerialization.jsonObject(with: payload) as? [String: Any],
              let count = object["max_tokens"] as? Int, (1...64).contains(count) else { throw URLError(.badURL) }
        var request = URLRequest(url: URL(string: "https://openrouter.ai/api/v1/chat/completions")!, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.httpBody = payload
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer " + String(decoding: key, as: UTF8.self), forHTTPHeaderField: "Authorization")
        let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200...299).contains(http.statusCode) else { return ["status": http.statusCode] }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 512 * 1024 else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        return ["status": http.statusCode, "data": try JSONSerialization.jsonObject(with: data)]
    }
}
