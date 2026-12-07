import AppKit
import ServiceManagement
import WebKit

/// Borderless panel that sits on the desktop layer (or floats on top when pinned)
/// and hosts the ASCII interface in a web view.
@MainActor
final class WidgetPanel: NSPanel {
    static let size = NSSize(width: 360, height: 400)

    private static let pinnedKey = "pinnedOnTop"
    private static let desktopLevel = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopIconWindow)) + 1)

    private let controller: SpotifyController
    private let bridge: WebBridge

    private var isPinned: Bool {
        get { UserDefaults.standard.bool(forKey: Self.pinnedKey) }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.pinnedKey)
            applyLevel()
        }
    }

    init(controller: SpotifyController, bridge: WebBridge) {
        self.controller = controller
        self.bridge = bridge
        super.init(contentRect: NSRect(origin: .zero, size: Self.size),
                   styleMask: [.borderless, .nonactivatingPanel],
                   backing: .buffered,
                   defer: false)

        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .darkAqua)
        // Note: adding .fullScreenNone here hides the window at desktop level.
        collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]

        let webView = bridge.webView
        webView.frame = NSRect(origin: .zero, size: Self.size)
        webView.autoresizingMask = [.width, .height]
        webView.menuBuilder = { [weak self] menu in self?.populate(menu) }
        contentView = webView

        if !setFrameUsingName("SpotifyWidgetPanel") {
            positionTopRight()
        }
        setContentSize(Self.size)
        setFrameAutosaveName("SpotifyWidgetPanel")
        applyLevel()
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    private func applyLevel() {
        level = isPinned ? .floating : Self.desktopLevel
        orderFrontRegardless()
    }

    private var revealTimer: Timer?

    /// On launch (or when opened again while running) the widget would appear
    /// behind every window at desktop level, looking like nothing happened.
    /// Float it on top for a few seconds so you can see it, then let it settle
    /// back onto the desktop, waiting while the mouse is over it.
    func reveal() {
        level = .floating
        orderFrontRegardless()
        revealTimer?.invalidate()
        revealTimer = Timer.scheduledTimer(withTimeInterval: 4, repeats: true) { [weak self] timer in
            MainActor.assumeIsolated {
                guard let self else { timer.invalidate(); return }
                if self.frame.contains(NSEvent.mouseLocation) { return }
                timer.invalidate()
                self.revealTimer = nil
                self.applyLevel()
            }
        }
    }

    private func positionTopRight() {
        guard let screen = NSScreen.main?.visibleFrame else { center(); return }
        setFrameOrigin(NSPoint(x: screen.maxX - Self.size.width - 24, y: screen.maxY - Self.size.height - 24))
    }

    // MARK: - Context menu

    func populate(_ menu: NSMenu) {
        let animals = NSMenuItem(title: "Animal", action: nil, keyEquivalent: "")
        let animalMenu = NSMenu()
        for (key, label) in WebBridge.animals {
            let item = NSMenuItem(title: label, action: #selector(chooseAnimal(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = key
            item.state = bridge.animal == key ? .on : .off
            animalMenu.addItem(item)
        }
        animals.submenu = animalMenu
        menu.addItem(animals)

        let over = NSMenuItem(title: "Animals Over Album", action: #selector(toggleOverAlbum), keyEquivalent: "")
        over.target = self
        over.state = bridge.animalsOverAlbum ? .on : .off
        menu.addItem(over)

        menu.addItem(.separator())

        let pin = NSMenuItem(title: "Pin on Top", action: #selector(togglePin), keyEquivalent: "")
        pin.target = self
        pin.state = isPinned ? .on : .off
        menu.addItem(pin)

        let login = NSMenuItem(title: "Open at Login", action: #selector(toggleLogin), keyEquivalent: "")
        login.target = self
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(login)

        menu.addItem(.separator())

        let open = NSMenuItem(title: "Open Spotify", action: #selector(openSpotify), keyEquivalent: "")
        open.target = self
        menu.addItem(open)

        menu.addItem(.separator())

        let quit = NSMenuItem(title: "Quit Spotify Widget", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        quit.target = NSApp
        menu.addItem(quit)
    }

    @objc private func chooseAnimal(_ sender: NSMenuItem) {
        if let key = sender.representedObject as? String { bridge.animal = key }
    }

    @objc private func toggleOverAlbum() {
        bridge.animalsOverAlbum.toggle()
    }

    @objc private func togglePin() {
        revealTimer?.invalidate()
        revealTimer = nil
        isPinned.toggle()
    }

    @objc private func openSpotify() { controller.openSpotify() }

    @objc private func toggleLogin() {
        let service = SMAppService.mainApp
        do {
            if service.status == .enabled {
                try service.unregister()
            } else {
                try service.register()
            }
        } catch {
            let alert = NSAlert(error: error)
            alert.messageText = "Couldn't change the login item"
            alert.runModal()
        }
    }
}

/// Web view that lets clicks through to the page only over its controls; a drag
/// anywhere else moves the window, and a plain click there startles the animals.
/// Right-click shows the widget's own menu instead of WebKit's.
final class WidgetWebView: WKWebView {
    /// Interactive regions in page coordinates (top-left origin), reported by the page.
    var hitRects: [CGRect] = []
    var menuBuilder: ((NSMenu) -> Void)?
    var onBackgroundClick: ((CGPoint) -> Void)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        let pagePoint = CGPoint(x: local.x, y: isFlipped ? local.y : bounds.height - local.y)
        if hitRects.contains(where: { $0.contains(pagePoint) }) {
            super.mouseDown(with: event)
            return
        }
        guard let window else { return }

        // Track the drag ourselves so we know whether it was a click or a move.
        let startMouse = NSEvent.mouseLocation
        let startOrigin = window.frame.origin
        var moved = false
        while let next = window.nextEvent(matching: [.leftMouseDragged, .leftMouseUp]) {
            if next.type == .leftMouseUp { break }
            let mouse = NSEvent.mouseLocation
            let dx = mouse.x - startMouse.x
            let dy = mouse.y - startMouse.y
            if !moved && hypot(dx, dy) < 3 { continue }
            moved = true
            window.setFrameOrigin(NSPoint(x: startOrigin.x + dx, y: startOrigin.y + dy))
        }
        if !moved { onBackgroundClick?(pagePoint) }
    }

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        menu.removeAllItems()
        menuBuilder?(menu)
    }
}
