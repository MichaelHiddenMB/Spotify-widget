// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "SpotifyWidget",
    platforms: [.macOS("14.4")],
    targets: [
        .executableTarget(name: "SpotifyWidget", path: "Sources/SpotifyWidget")
    ]
)
