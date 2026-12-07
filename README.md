# Spotify-widget

A Spotify player that lives on your Mac desktop, drawn entirely in ASCII:

- **Album art** in the center, converted to coloured ASCII characters (asciify-style), inside a `+---+` frame that flashes on the beat.
- **Colours follow the album.**
  - The background becomes a dark tint of the cover's main colour.
  - The animals are recoloured to match: red butterflies for a red cover, teal for a teal one.
  - The glow the animals leave behind matches too: click bursts, beat ripples, koi ripples, frog splashes and crab footprints.
  - The beat flashes on the album frame (and the spinning record's label) use a bright version of the cover's colour.
  - Black-and-white covers keep the default look. Colours ease over about a second when the song changes.
- **[ascii-animals](https://github.com/DesignerStephen1/ascii-animals)** move around the widget and dance to the music:
  - **Shapes:** each species has its own set of figures around the album, in calm, busy and climax groups:
    - **Butterflies:** flowers, wings, pinwheels and a galaxy spiral.
    - **Koi:** schools chasing each other in trains.
    - **Jellyfish:** a bloom that opens and closes once a bar.
    - **Dragonflies:** darting between the points of a star.
    - **Frogs:** hopping round a box and a star.
    - **Cranes:** V formations.
    - **Crabs:** marching round a box and turning like a pinwheel.

    A figure is different each time it comes up (petal count, tilt, how many trains, which way round), and recent figures aren't repeated.
  - **Changing shapes:** the figure changes every 2–4 bars on a strong beat. Reaching the climax, or a drop (a sudden jump in loudness), breaks straight into a new one with a burst.
  - **On the beat:** every hit is measured for how hard it lands, so a heavy kick moves things much more than a light tap.
    - The animals swell bigger with each hit, then ease back.
    - How the figure reacts changes every 8 beats. It might breathe out, pull in, swap odd and even animals in and out, send a wave round, twist, or surge forward.
    - In "wings" the flock forms a butterfly: animals loop out from behind the album to each wingtip, and the wings beat open and closed with the music. In "star" the animals dart to the next point.
  - **Build-ups and climaxes:** the widget tracks how close the song is to its climax.
    - It compares each passage's loudness with the loudest part of the song lately, and also looks at how busy the kicks are and whether it's building.
    - Laps are timed to the song's tempo and get shorter as the song builds, from about 26 beats per lap to about 9.
    - The figures open wider, the animals get bigger and faster, and the hits land harder.
    - Each species also changes its own motion: faster wingbeats and tail beats, fewer glides, jellies pulsing harder, crabs no longer pausing.
    - Quiet intros and breakdowns draw them back in and slow them down.
  - **Fast beat parts:** when the kicks speed up (a double-time section, a 170+ BPM drop), every animal moves faster, steadily, for as long as it lasts. The figures go round quicker, the animals cruise faster, and their wings, tails and legs speed up. It kicks in within a few seconds and eases off a few seconds after the part ends.
  - **Song changes:** skipping or a new song sends everyone flying, and then they regroup.
  - **Beat glow:** every beat sends a glow off the album frame, sized by how hard it hit.
  - **Pause:** when paused or very quiet they let go of the shape and drift. Beats then also scatter them out from the album frame.
  - **In sync with what you hear:** the widget hears Spotify's audio before your speakers or headphones play it (about 170 ms early on AirPods). It reads the output device's latency and holds each beat back until the sound actually reaches you.
- **Controls:**
  - Icons styled like Spotify's own player: shuffle, previous, a white play/pause button, next and repeat.
  - Shuffle and repeat are grey when off and green with a dot when on, and always match Spotify. Repeat is on/off only, because that's all Spotify exposes to other apps; set repeat-one in Spotify itself.
  - A progress bar you can drag to scrub through the song, and a draggable `vol [####....]` bar.

It controls the Spotify desktop app through AppleScript, so you don't need Premium or a login.

## Build & run

Requires macOS 14.4+, the Xcode Command Line Tools (`xcode-select --install`) and Node.js.

```sh
./build.sh                               # builds web UI + app, installs ~/Applications/SpotifyWidget.app
open ~/Applications/SpotifyWidget.app
```

## Permissions

macOS asks for two permissions:

1. **"Spotify Widget wants to control Spotify"**: needed for the buttons and to read what's playing.
2. **System audio recording**: needed so the animals can hear the beat.
   - The widget taps **only Spotify's audio**.
   - Each buffer is reduced to a loudness number and a bass number, then discarded. Nothing is recorded or saved.
   - If you deny it, the animals follow a gentle made-up pulse instead.

You can change either permission in System Settings › Privacy & Security.

`build.sh` signs the app with a local self-signed certificate, created once in its own keychain (`~/Library/Application Support/SpotifyWidget/signing.keychain-db`). Because the signature stays the same between builds, macOS remembers these permissions after a rebuild.

## Using it

- **Drag** anywhere outside the controls to move the widget.
- **Click** the background to send out a pulse of glow, in the album's colour. Clicks don't affect the animals.
- **Right-click** for these options:
  - **Animal** (butterflies, koi, jellyfish, dragonflies, frogs, cranes, crabs)
  - **Animals Over Album**
    - Off (the default): the album art stays on top. The figures run round a track down the strips either side of the album and along under it, slipping behind the cover at the top.
    - On: every animal flies in front of the art, and the figures circle the album itself.
  - **Pin on Top**
  - **Open at Login**
  - **Open Spotify**
  - **Quit**

## How it's put together

| Path | Purpose |
| --- | --- |
| `Sources/SpotifyWidget/SpotifyController.swift` | AppleScript bridge to Spotify and polling |
| `Sources/SpotifyWidget/SpotifyAudioTap.swift` | Core Audio process tap on Spotify → timestamped loudness + bass slices, and the output device's latency |
| `Sources/SpotifyWidget/WebBridge.swift` | Hosts the web UI; pushes state, artwork and audio in, receives commands |
| `Sources/SpotifyWidget/WidgetPanel.swift` | Borderless desktop-level window, drag handling, right-click menu |
| `web/src/main.ts` | The interface: layout, controls, music → animal reactions |
| `web/src/asciiArt.ts` | Album cover → coloured ASCII, and the spinning ASCII record placeholder |
| `web/src/rhythm.ts` | Beat detection and energy from the audio levels |
| `web/src/choreo.ts` | Music-driven choreography: the shapes the animals draw and when they change |
| `web/src/palette.ts` | Picks the cover's dominant colour for the background tint and animal hue |
| `web/vendor/ascii-animals/` | Vendored ascii-animals engine (MIT). See below. |

### Implementation notes

- **Desktop level:**
  - At desktop level macOS reports the window as occluded, and WebKit would normally pause animation.
  - The widget turns that check off with a WebKit private setting (`_setWindowOcclusionDetectionEnabled:`).
  - If a future macOS removes the setting, the animals only move while pinned on top.

## Credits

The animals are from [ascii-animals](https://github.com/DesignerStephen1/ascii-animals) by Stephen Zhang and drewdi, MIT licensed. The vendored copy is in `web/vendor/ascii-animals/`, with its `LICENSE` and the upstream commit in `VERSION`.

A few small additions are marked `(spotify-widget)`:
- `Flock.scare()`, so beats can scatter animals without triggering koi feeding.
- Public `startle()`/`scare()`/`pulse()` methods on `AnimalEngine`. `pulse()` is just the glow; clicks use it.
- `AsciiRenderer.setColors()` and `AnimalEngine.setColors()`, for the album-tinted background and trail colour.
- A choreography hook: `Flock.guide`, `Flock.headingFor()` / `gripFor()` and `AnimalEngine.setGuide()`. Each animal asks `headingFor()` instead of reading `flock.heading` directly.
