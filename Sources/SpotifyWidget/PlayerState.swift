import Foundation

struct PlayerState: Equatable {
    var isStopped = true
    var isPlaying = false
    var trackID = ""
    var title = ""
    var artist = ""
    var album = ""
    var artworkURL: URL?
    /// Seconds.
    var duration: Double = 0
    /// Seconds, as sampled at `SpotifyController.sampledAt`.
    var position: Double = 0
    var shuffling = false
    var repeating = false
    /// 0...100
    var volume: Double = 50
}
