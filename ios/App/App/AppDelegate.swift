import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Window creation, the launch curtain and the WKWebView layout fix
        // all live in SceneDelegate now (UIScene lifecycle, required by
        // iOS 27 / Xcode 27) - the AppDelegate no longer owns a window.
        return true
    }

    // Names SceneDelegate as the scene delegate for each new scene; the
    // Info.plist's UIApplicationSceneManifest points at the same class.
    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }

    // Forwards the APNs device token (or registration failure) to
    // @capacitor/push-notifications, which is listening for these
    // notifications. Required boilerplate per Capacitor's push-notifications
    // plugin setup docs - without this, PushNotifications.register() never
    // fires its 'registration' event on iOS.
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }

}
