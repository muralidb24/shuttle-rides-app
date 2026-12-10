import UIKit
import Capacitor

// iOS 27 / Xcode 27 require every app to adopt the UIScene lifecycle - an app
// still booting through the old AppDelegate-owned-window path crashes at
// launch with UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption.
// The window, launch curtain and WKWebView layout fix that used to live in
// AppDelegate now live here, because under scenes the AppDelegate no longer
// owns a window and its applicationDidBecomeActive etc. are never called.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    private var launchCurtain: UIView?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = CAPBridgeViewController()
        window?.makeKeyAndVisible()

        // Cover the screen with the same image as the native launch screen,
        // as early as possible, so the orientation-cycle fix triggered in
        // sceneDidBecomeActive below happens out of sight - otherwise the
        // app's real content briefly, visibly rotates on every launch,
        // which looks broken even though it's fixing something.
        showLaunchCurtain()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        // WKWebView occasionally finishes its very first layout pass with
        // its internal viewport bookkeeping (window.innerWidth/innerHeight)
        // stuck at a smaller size than the device's actual screen, even
        // though the DOM itself is correctly laid out to the full screen -
        // confirmed live via Safari Web Inspector. Neither a synthetic JS
        // 'resize' event, nor toggling the viewport meta tag, nor a frame
        // change, nor a page reload budges those numbers; only a real
        // interface-orientation transition (UIWindowScene) does. So this
        // requests landscape-then-portrait through Apple's official API,
        // hidden behind the launch curtain.
        //
        // In practice this bug only shows up on a genuinely fresh
        // WKWebView (first launch after install, or right after signing
        // out), so check first, cheaply, and only pay for the disruptive fix
        // on the rare launches that actually need it.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            self.checkAndFixLayoutIfNeeded()
        }

        // Safety net: whatever happens above (the check/orientation request
        // failing, the window scene not being ready, some future edge
        // case), never leave the curtain up indefinitely - hideLaunchCurtain
        // is a no-op if it's already been taken down by then.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            self.hideLaunchCurtain()
        }
    }

    private func showLaunchCurtain() {
        guard let window = window, launchCurtain == nil else { return }
        let curtain = UIImageView(image: UIImage(named: "Splash"))
        curtain.contentMode = .scaleAspectFill
        curtain.backgroundColor = .white
        curtain.frame = window.bounds
        curtain.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        window.addSubview(curtain)
        launchCurtain = curtain
    }

    private func hideLaunchCurtain() {
        guard let curtain = launchCurtain else { return }
        launchCurtain = nil
        UIView.animate(withDuration: 0.2, animations: {
            curtain.alpha = 0
        }, completion: { _ in
            curtain.removeFromSuperview()
        })
    }

    private func checkAndFixLayoutIfNeeded() {
        guard let bridgeVC = window?.rootViewController as? CAPBridgeViewController,
              let webView = bridgeVC.webView else {
            hideLaunchCurtain()
            return
        }
        // A small tolerance rather than an exact match, so this doesn't
        // false-positive on trivial rounding differences.
        webView.evaluateJavaScript(
            "window.innerWidth < screen.width - 5 || window.innerHeight < screen.height - 5"
        ) { [weak self] result, _ in
            guard let self = self else { return }
            let needsFix = (result as? Bool) ?? false
            if needsFix, #available(iOS 16.0, *) {
                self.performOrientationCycle()
            } else {
                self.hideLaunchCurtain()
            }
        }
    }

    @available(iOS 16.0, *)
    private func performOrientationCycle() {
        guard let windowScene = window?.windowScene else {
            hideLaunchCurtain()
            return
        }
        windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: .landscapeRight)) { _ in
            // Best-effort - if the device can't satisfy landscape for some
            // reason, there's nothing more useful to do than leave the
            // layout as-is. The 1.5s safety net above still takes the
            // curtain down either way.
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait)) { _ in }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                self.hideLaunchCurtain()
            }
        }
    }
}
