import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    let store = ServerStore()
    private(set) lazy var sharing = Sharing(store: store)
    let notices = PhoneNotices()
    private(set) lazy var away = AwayWatch(time: PhoneTime(), notices: notices)

    static var shared: AppDelegate? { UIApplication.shared.delegate as? AppDelegate }

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        PhoneTime.registerLook { [store, away] in
            await away.lookNow { server in
                store.servers.first { $0.id == server }.flatMap { try? ChatViewController.opener(to: $0) }
            }
        }
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: "Main", sessionRole: session.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var chat: ChatViewController?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene, let app = AppDelegate.shared else { return }
        let opened = options.notificationResponse.flatMap(PhoneNotices.place)
        let chat = ChatViewController(store: app.store, sharing: app.sharing, away: app.away, opening: opened)
        app.notices.onOpen = { [weak chat] server, id in chat?.open(id, on: server) }
        let window = UIWindow(windowScene: scene)
        // The bar is only used where the device has a strip for it beside the chat.
        let navigation = UINavigationController(rootViewController: chat)
        navigation.isNavigationBarHidden = true
        window.rootViewController = navigation
        window.makeKeyAndVisible()
        self.chat = chat
        self.window = window
    }

    func sceneDidBecomeActive(_ scene: UIScene) { chat?.resume() }
    func sceneDidEnterBackground(_ scene: UIScene) { chat?.pause() }
    func sceneDidDisconnect(_ scene: UIScene) { chat?.leave() }
}
