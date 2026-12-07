import AppKit
import Combine
import CoreAudio
import WebKit

/// Connects the web interface (Resources/web) to Spotify and the audio tap:
/// pushes player state, artwork and audio levels in; takes commands out.
@MainActor
final class WebBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    static let animals: [(key: String, label: String)] = [
        ("butterflies", "Butterflies"),
        ("koi", "Koi"),
        ("jellyfish", "Jellyfish"),
        ("dragonflies", "Dragonflies"),
        ("frogs", "Frogs"),
        ("cranes", "Cranes"),
        ("crabs", "Crabs"),
    ]
    private static let animalKey = "animal"
    private static let overAlbumKey = "animalsOverAlbum"

    let webView: WidgetWebView
    private let controller: SpotifyController
    private let tap = SpotifyAudioTap()

    private var isReady = false
    private var pushScheduled = false
    private var lastPushedJSON = ""
    private var cancellables = Set<AnyCancellable>()

    private var artworkURL: URL?
    private var artworkTask: URLSessionDataTask?

    private var audioTimer: Timer?
    private var silentSince: Date?
    private var lastTapAttempt = Date.distantPast
    private var failedTapAttempts = 0
    /// Output device latency (s): how far behind the tap the music is actually heard.
    private var outputLatency: Double = 0
    private var latencyCheckedAt = Date.distantPast

    var animal: String {
        get {
            let saved = UserDefaults.standard.string(forKey: Self.animalKey) ?? ""
            return Self.animals.contains { $0.key == saved } ? saved : "butterflies"
        }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.animalKey)
            call("widget.setAnimal(\(Self.jsonString(newValue)))")
        }
    }

    /// Whether the animals fly in front of the album art (off: the art is always on top).
    var animalsOverAlbum: Bool {
        get { UserDefaults.standard.bool(forKey: Self.overAlbumKey) }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.overAlbumKey)
            call("widget.setOverAlbum(\(newValue))")
        }
    }

    init(controller: SpotifyController) {
        self.controller = controller

        let config = WKWebViewConfiguration()
        let content = WKUserContentController()
        config.userContentController = content
        webView = WidgetWebView(frame: NSRect(origin: .zero, size: WidgetPanel.size), configuration: config)
        webView.setValue(false, forKey: "drawsBackground")
        webView.isInspectable = true
        Self.disableOcclusionThrottling(webView)

        super.init()

        content.add(WeakMessageHandler(self), name: "widget")
        webView.navigationDelegate = self
        webView.onBackgroundClick = { [weak self] point in
            self?.call("widget.tap(\(point.x), \(point.y))")
        }

        controller.objectWillChange
            .sink { [weak self] _ in self?.schedulePush() }
            .store(in: &cancellables)

        if let web = Bundle.main.resourceURL?.appendingPathComponent("web"),
           FileManager.default.fileExists(atPath: web.appendingPathComponent("index.html").path) {
            webView.loadFileURL(web.appendingPathComponent("index.html"), allowingReadAccessTo: web)
        } else {
            NSLog("SpotifyWidget: web resources missing; run ./build.sh")
        }
    }

    // MARK: - Page → Swift

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "ready":
            isReady = true
            call("widget.setAnimal(\(Self.jsonString(animal)))")
            call("widget.setOverAlbum(\(animalsOverAlbum))")
            lastPushedJSON = ""
            pushState()
            sendArtwork(force: true)
        case "cmd":
            switch body["cmd"] as? String {
            case "playPause": controller.playPause()
            case "next": controller.nextTrack()
            case "previous": controller.previousTrack()
            case "shuffle": controller.toggleShuffle()
            case "repeat": controller.toggleRepeat()
            case "openSpotify": controller.openSpotify()
            default: break
            }
        case "volume":
            if let value = body["value"] as? Double { controller.setVolume(value) }
            if let dragging = body["dragging"] as? Bool { controller.volumeDragChanged(dragging) }
        case "seek":
            if let position = body["position"] as? Double { controller.seek(to: position) }
        case "hit":
            let rects = (body["rects"] as? [[Double]]) ?? []
            webView.hitRects = rects.compactMap { r in
                r.count == 4 ? CGRect(x: r[0], y: r[1], width: r[2], height: r[3]) : nil
            }
        case "log":
            NSLog("SpotifyWidget[web]: %@", (body["message"] as? String) ?? "")
        default:
            break
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        isReady = false
        webView.reload()
    }

    // MARK: - Swift → page

    private func schedulePush() {
        guard !pushScheduled else { return }
        pushScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pushScheduled = false
            self.pushState()
            self.sendArtwork(force: false)
            self.updateAudio()
        }
    }

    private struct WebState: Encodable {
        let running: Bool
        let playing: Bool
        let stopped: Bool
        let title: String
        let artist: String
        let album: String
        let trackID: String
        let position: Double
        let duration: Double
        let shuffle: Bool
        let repeating: Bool
        let volume: Double
        let error: String?
    }

    private func pushState() {
        guard isReady else { return }
        let s = controller.state
        let web = WebState(
            running: controller.isRunning,
            playing: s.isPlaying,
            stopped: s.isStopped,
            title: s.title,
            artist: s.artist,
            album: s.album,
            trackID: s.trackID,
            position: controller.position(at: Date()),
            duration: s.duration,
            shuffle: s.shuffling,
            repeating: s.repeating,
            volume: controller.volume,
            error: controller.errorMessage)
        guard let data = try? JSONEncoder().encode(web), let json = String(data: data, encoding: .utf8) else { return }
        guard json != lastPushedJSON else { return }
        lastPushedJSON = json
        call("widget.update(\(json))")
    }

    private func sendArtwork(force: Bool) {
        guard isReady else { return }
        let url = controller.isRunning && !controller.state.isStopped ? controller.state.artworkURL : nil
        guard force || url != artworkURL else { return }
        artworkURL = url
        artworkTask?.cancel()
        guard let url else {
            call("widget.artwork(null)")
            return
        }
        artworkTask = URLSession.shared.dataTask(with: url) { [weak self] data, response, _ in
            let mime = (response as? HTTPURLResponse)?.mimeType ?? "image/jpeg"
            let dataURL = data.map { "data:\(mime);base64,\($0.base64EncodedString())" }
            DispatchQueue.main.async {
                guard let self, self.artworkURL == url, let dataURL else { return }
                self.call("widget.artwork(\(Self.jsonString(dataURL)))")
            }
        }
        artworkTask?.resume()
    }

    private func call(_ script: String) {
        guard isReady else { return }
        webView.evaluateJavaScript("window.widget && \(script)", completionHandler: nil)
    }

    private static func jsonString(_ s: String) -> String {
        guard let data = try? JSONEncoder().encode(s), let json = String(data: data, encoding: .utf8) else { return "\"\"" }
        return json
    }

    // MARK: - Audio

    private func updateAudio() {
        let listen = controller.isRunning && controller.state.isPlaying
        if listen {
            if audioTimer == nil {
                let timer = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
                    MainActor.assumeIsolated { self?.audioTick() }
                }
                RunLoop.main.add(timer, forMode: .common)
                audioTimer = timer
            }
        } else {
            audioTimer?.invalidate()
            audioTimer = nil
            if tap.isRunning { tap.stop() }
            silentSince = nil
            call("widget.audio(0, 0)")
        }
    }

    private func audioTick() {
        if !tap.isRunning {
            // Back off if the tap keeps failing (e.g. Spotify has no audio process yet).
            let wait: TimeInterval = failedTapAttempts < 3 ? 2 : 30
            guard Date().timeIntervalSince(lastTapAttempt) > wait else { return }
            lastTapAttempt = Date()
            if tap.start() {
                silentSince = nil
            } else {
                failedTapAttempts += 1
            }
            return
        }

        let chunks = tap.drain()
        if chunks.allSatisfy({ !$0.nonZero }) {
            // Pure digital silence while Spotify says it's playing: permission denied,
            // output device changed, or Spotify moved audio to another process.
            let since = silentSince ?? Date()
            silentSince = since
            if Date().timeIntervalSince(since) > 6 {
                tap.stop()
                failedTapAttempts += 1
                silentSince = nil
            }
        } else {
            silentSince = nil
            failedTapAttempts = 0
        }
        // Re-read the output latency now and then: switching between AirPods and
        // speakers changes it by ~150 ms.
        if Date().timeIntervalSince(latencyCheckedAt) > 2 {
            outputLatency = SpotifyAudioTap.outputLatency()
            latencyCheckedAt = Date()
        }
        guard !chunks.isEmpty else { return }

        // Send each slice with how many ms from now it will be heard, so the page
        // can react exactly when the sound reaches your ears, not when we tapped it.
        let now = Double(AudioConvertHostTimeToNanos(AudioGetCurrentHostTime()))
        let items = chunks.map { chunk -> String in
            let age = (now - Double(AudioConvertHostTimeToNanos(chunk.hostTime))) / 1e9
            let delayMs = (outputLatency - age) * 1000
            return String(format: "[%.1f,%.5f,%.5f]", delayMs, chunk.level, chunk.bass)
        }
        call("widget.audioChunks([\(items.joined(separator: ","))])")
    }

    /// At desktop level macOS reports the window as occluded, and WebKit then
    /// pauses requestAnimationFrame, freezing the animals. Turn that check off.
    /// (WebKit SPI; skipped harmlessly if a future WebKit drops it.)
    private static func disableOcclusionThrottling(_ webView: WKWebView) {
        let selector = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        guard webView.responds(to: selector) else {
            NSLog("SpotifyWidget: occlusion detection SPI unavailable; animation may pause at desktop level")
            return
        }
        typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
        let setter = unsafeBitCast(webView.method(for: selector), to: Setter.self)
        setter(webView, selector, false)
    }
}

/// WKUserContentController retains its handlers; this breaks the cycle.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
