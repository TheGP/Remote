import Foundation
import UniformTypeIdentifiers
import WebKit

/// Serves the chat page from the app bundle. Nothing is loaded from the network.
final class WebAssets: NSObject, WKURLSchemeHandler {
    static let scheme = "remotecodex"
    static let page = URL(string: "remotecodex://app/index.html")!
    private let root: URL

    init(root: URL = Bundle.main.resourceURL!.appending(path: "web", directoryHint: .isDirectory)) {
        self.root = root.standardizedFileURL
    }

    func file(for url: URL) -> URL? {
        guard url.scheme == Self.scheme, url.host() == "app" else { return nil }
        let file = root.appending(path: url.path(percentEncoded: false)).standardizedFileURL
        return file.path.hasPrefix(root.path + "/") ? file : nil
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, let file = file(for: url), let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let type = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        let isText = type.hasPrefix("text/") || type.hasSuffix("javascript")
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Content-Type": isText ? type + "; charset=utf-8" : type,
            "Content-Length": String(data.count),
            "Cache-Control": "no-store"
        ])!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}
