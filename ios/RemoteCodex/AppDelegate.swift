import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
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
        guard let scene = scene as? UIWindowScene else { return }
        let chat = ChatViewController(store: ServerStore())
        let window = UIWindow(windowScene: scene)
        window.rootViewController = chat
        window.makeKeyAndVisible()
        self.chat = chat
        self.window = window
    }

    func sceneDidBecomeActive(_ scene: UIScene) { chat?.resume() }
    func sceneDidEnterBackground(_ scene: UIScene) { chat?.pause() }
    func sceneDidDisconnect(_ scene: UIScene) { chat?.pause(disconnecting: true) }
}
