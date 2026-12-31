import Foundation
import Testing
import UserNotifications
@testable import RemoteCodex

@MainActor
struct NoticeTests {
    /// iOS makes these two itself, so there is no public way to create them.
    private func tap(_ info: [String: String]) throws -> UNNotificationResponse {
        let content = UNMutableNotificationContent()
        content.userInfo = info
        let notification = try #require(class_createInstance(UNNotification.self, 0) as? UNNotification)
        notification.setValue(UNNotificationRequest(identifier: "chat", content: content, trigger: nil), forKey: "request")
        let response = try #require(class_createInstance(UNNotificationResponse.self, 0) as? UNNotificationResponse)
        response.setValue(notification, forKey: "notification")
        return response
    }

    /// iOS stops the app when the end of a tap is reported from any other thread than the main one.
    @Test(arguments: [true, false]) func reportsTheEndOfATapOnTheMainThread(ours: Bool) async throws {
        let server = UUID(), notices = PhoneNotices()
        var opened: [String] = []
        notices.onOpen = { opened.append($0.uuidString + " " + $1) }
        let response = try tap(ours ? ["server": server.uuidString, "chat": "one"] : [:])
        let delegate: any UNUserNotificationCenterDelegate = notices
        let onMain = await withCheckedContinuation { done in
            delegate.userNotificationCenter?(.current(), didReceive: response) { done.resume(returning: Thread.isMainThread) }
        }
        #expect(onMain)
        #expect(opened == (ours ? [server.uuidString + " one"] : []))
    }
}
