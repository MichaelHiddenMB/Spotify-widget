import AppKit

@main
enum SpotifyWidgetApp {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory) // no Dock icon
        app.run()
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var controller: SpotifyController?
    private var bridge: WebBridge?
    private var panel: WidgetPanel?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let controller = SpotifyController()
        let bridge = WebBridge(controller: controller)
        let panel = WidgetPanel(controller: controller, bridge: bridge)
        panel.reveal()
        self.controller = controller
        self.bridge = bridge
        self.panel = panel
    }

    /// Opening the app again (Spotlight, Finder, Dock) while it's already running.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        panel?.reveal()
        return false
    }
}
