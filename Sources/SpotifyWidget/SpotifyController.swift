import AppKit
import Combine

private let spotifyBundleID = "com.spotify.client"

/// Talks to the Spotify desktop app over AppleScript and publishes its state.
@MainActor
final class SpotifyController: ObservableObject {
    @Published private(set) var isRunning = false
    @Published private(set) var state = PlayerState()
    @Published private(set) var errorMessage: String?
    /// Bound to the volume slider; may run ahead of `state.volume` while dragging.
    @Published private(set) var volume: Double = 50

    /// When `state.position` was sampled, used to interpolate the progress bar.
    private(set) var sampledAt = Date()

    private var pollTimer: Timer?
    private var scripts: [String: NSAppleScript] = [:]
    private var observers: [(NotificationCenter, NSObjectProtocol)] = []

    private var isDraggingVolume = false
    private var pendingVolume: Double?
    private var volumeFlushScheduled = false
    private var lastVolumeWrite = Date.distantPast

    /// After the user changes shuffle/repeat, Spotify can report the old value for
    /// a moment; trust the user's choice until then instead of flickering back.
    private var userShuffle: (value: Bool, until: Date)?
    private var userRepeat: (value: Bool, until: Date)?

    init() {
        let dnc = DistributedNotificationCenter.default()
        let token = dnc.addObserver(forName: .init("com.spotify.client.PlaybackStateChanged"),
                                    object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh() }
        }
        observers.append((dnc, token))

        let wnc = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didLaunchApplicationNotification,
                     NSWorkspace.didTerminateApplicationNotification] {
            let token = wnc.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                guard app?.bundleIdentifier == spotifyBundleID else { return }
                MainActor.assumeIsolated {
                    // Spotify needs a moment after launch before it answers AppleScript.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self?.refresh() }
                    self?.refresh()
                }
            }
            observers.append((wnc, token))
        }

        refresh()
    }

    // MARK: - Derived values

    /// Interpolated playback position for smooth progress display.
    func position(at date: Date) -> Double {
        guard state.isPlaying else { return state.position }
        return min(state.duration, state.position + date.timeIntervalSince(sampledAt))
    }

    // MARK: - Commands

    func playPause() {
        guard isRunning else { return }
        state.isPlaying.toggle() // optimistic
        run("tell application \"Spotify\" to playpause")
        refresh()
    }

    func nextTrack() {
        guard isRunning else { return }
        run("tell application \"Spotify\" to next track")
        refreshSoon()
    }

    func previousTrack() {
        guard isRunning else { return }
        run("tell application \"Spotify\" to previous track")
        refreshSoon()
    }

    func toggleShuffle() {
        guard isRunning else { return }
        state.shuffling.toggle() // optimistic
        userShuffle = (state.shuffling, Date().addingTimeInterval(1.5))
        run("tell application \"Spotify\" to set shuffling to \(state.shuffling)")
        refreshSoon()
    }

    /// Spotify only exposes repeat as on/off over AppleScript, so it's a toggle
    /// just like shuffle.
    func toggleRepeat() {
        guard isRunning else { return }
        state.repeating.toggle() // optimistic
        userRepeat = (state.repeating, Date().addingTimeInterval(1.5))
        run("tell application \"Spotify\" to set repeating to \(state.repeating)")
        refreshSoon()
    }

    /// Jump to a point in the current song, in seconds.
    func seek(to seconds: Double) {
        guard isRunning, !state.isStopped else { return }
        let target = max(0, min(seconds, max(0, state.duration - 0.5)))
        state.position = target // optimistic
        sampledAt = Date()
        run(String(format: "tell application \"Spotify\" to set player position to %.2f", target), cache: false)
        refreshSoon()
    }

    func setVolume(_ value: Double) {
        volume = value
        pendingVolume = value
        let sinceLast = Date().timeIntervalSince(lastVolumeWrite)
        if sinceLast >= 0.08 {
            flushVolume()
        } else if !volumeFlushScheduled {
            volumeFlushScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + (0.08 - sinceLast)) { [weak self] in
                self?.volumeFlushScheduled = false
                self?.flushVolume()
            }
        }
    }

    func volumeDragChanged(_ dragging: Bool) {
        isDraggingVolume = dragging
        if !dragging { flushVolume() }
    }

    func openSpotify() {
        if let app = NSRunningApplication.runningApplications(withBundleIdentifier: spotifyBundleID).first {
            app.activate()
            return
        }
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: spotifyBundleID) else { return }
        NSWorkspace.shared.openApplication(at: url, configuration: .init())
    }

    // MARK: - Polling

    private func refreshSoon() {
        refresh()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in self?.refresh() }
    }

    func refresh() {
        defer { scheduleNextPoll() }

        // Never send Apple Events unless Spotify is already running: a
        // `tell application "Spotify"` would launch it.
        isRunning = !NSRunningApplication.runningApplications(withBundleIdentifier: spotifyBundleID).isEmpty
        guard isRunning else {
            state = PlayerState()
            errorMessage = nil
            return
        }

        guard let result = run(Self.stateScript) else { return }
        guard var new = Self.parse(result) else { return }
        let now = Date()

        // After the user changes shuffle/repeat here, Spotify can briefly report
        // the old value; trust the user's choice for a moment instead of flickering.
        if let pending = userShuffle {
            if now < pending.until {
                new.shuffling = pending.value
            } else {
                userShuffle = nil
            }
        }
        if let pending = userRepeat {
            if now < pending.until {
                new.repeating = pending.value
            } else {
                userRepeat = nil
            }
        }

        state = new
        sampledAt = now
        if !isDraggingVolume, pendingVolume == nil, now.timeIntervalSince(lastVolumeWrite) > 1 {
            volume = new.volume
        }
    }

    private func scheduleNextPoll() {
        pollTimer?.invalidate()
        let interval: TimeInterval = isRunning ? 1.0 : 3.0
        pollTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh() }
        }
    }

    private func flushVolume() {
        guard isRunning, let v = pendingVolume else { return }
        pendingVolume = nil
        lastVolumeWrite = Date()
        run("tell application \"Spotify\" to set sound volume to \(Int(v.rounded()))")
    }

    // MARK: - AppleScript

    private static let stateScript = """
    tell application "Spotify"
        set ps to player state as string
        set sh to shuffling
        set rp to repeating
        set vol to sound volume
        if ps is "stopped" then return {ps, sh, rp, vol}
        set pos to player position
        set t to current track
        set tid to ""
        set nm to ""
        set ar to ""
        set al to ""
        set art to ""
        set dur to 0
        try
            set tid to id of t
            set nm to name of t
            set ar to artist of t
            set al to album of t
            set dur to duration of t
        end try
        try
            set art to artwork url of t
        end try
        return {ps, sh, rp, vol, pos, tid, nm, ar, al, art, dur}
    end tell
    """

    @discardableResult
    private func run(_ source: String, cache: Bool = true) -> NSAppleEventDescriptor? {
        let script: NSAppleScript
        if let cached = scripts[source] {
            script = cached
        } else {
            guard let s = NSAppleScript(source: source) else { return nil }
            var compileError: NSDictionary?
            s.compileAndReturnError(&compileError)
            if cache { scripts[source] = s }
            script = s
        }

        var error: NSDictionary?
        let result = script.executeAndReturnError(&error)
        if let error {
            let code = error[NSAppleScript.errorNumber] as? Int ?? 0
            switch code {
            case -1743:
                errorMessage = "Allow access in System Settings › Privacy & Security › Automation"
            case -600, -609:
                break // Spotify quit mid-call; next poll will notice.
            default:
                errorMessage = (error[NSAppleScript.errorMessage] as? String) ?? "Spotify error \(code)"
            }
            return nil
        }
        errorMessage = nil
        return result
    }

    private static func parse(_ d: NSAppleEventDescriptor) -> PlayerState? {
        guard d.numberOfItems >= 4 else { return nil }
        func item(_ i: Int) -> NSAppleEventDescriptor? { d.atIndex(i) }

        var s = PlayerState()
        let ps = item(1)?.stringValue ?? "stopped"
        s.isStopped = ps == "stopped"
        s.isPlaying = ps == "playing"
        s.shuffling = item(2)?.booleanValue ?? false
        s.repeating = item(3)?.booleanValue ?? false
        s.volume = item(4)?.doubleValue ?? 50

        if d.numberOfItems >= 11 {
            s.position = item(5)?.doubleValue ?? 0
            s.trackID = item(6)?.stringValue ?? ""
            s.title = item(7)?.stringValue ?? ""
            s.artist = item(8)?.stringValue ?? ""
            s.album = item(9)?.stringValue ?? ""
            if let art = item(10)?.stringValue, !art.isEmpty { s.artworkURL = URL(string: art) }
            s.duration = (item(11)?.doubleValue ?? 0) / 1000
        }
        return s
    }
}
