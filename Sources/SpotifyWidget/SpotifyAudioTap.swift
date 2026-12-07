import AudioToolbox
import CoreAudio
import Foundation
import os

/// Listens to Spotify's audio output (and only Spotify's) through a Core Audio
/// process tap, and reports loudness + bass energy for the animals to react to.
///
/// Nothing is recorded or stored: each buffer is reduced to two numbers and dropped.
/// macOS asks once for "System Audio Recording Only" permission. If it's denied the
/// tap delivers silence and the web side falls back to a gentle synthetic pulse.
final class SpotifyAudioTap {
    private(set) var isRunning = false

    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private let meter = Meter()
    private let ioQueue = DispatchQueue(label: "SpotifyWidget.audio", qos: .userInteractive)

    deinit { stop() }

    /// Returns false if Spotify has no audio process yet or Core Audio refused.
    @discardableResult
    func start() -> Bool {
        stop()
        let processes = Self.spotifyProcessObjects()
        guard !processes.isEmpty, let outputUID = Self.defaultOutputDeviceUID() else { return false }

        let description = CATapDescription(stereoMixdownOfProcesses: processes)
        description.uuid = UUID()
        description.name = "Spotify Widget"
        description.isPrivate = true
        description.muteBehavior = .unmuted

        var tap = AudioObjectID(kAudioObjectUnknown)
        guard AudioHardwareCreateProcessTap(description, &tap) == noErr else { return false }
        tapID = tap

        let aggregate: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Spotify Widget Tap",
            kAudioAggregateDeviceUIDKey: "com.local.SpotifyWidget.tap.\(UUID().uuidString)",
            kAudioAggregateDeviceMainSubDeviceKey: outputUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapDriftCompensationKey: true,
                kAudioSubTapUIDKey: description.uuid.uuidString,
            ]],
        ]
        var agg = AudioObjectID(kAudioObjectUnknown)
        guard AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &agg) == noErr else {
            stop()
            return false
        }
        aggregateID = agg

        guard let format = Self.tapFormat(tap),
              format.mFormatID == kAudioFormatLinearPCM,
              format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              format.mBitsPerChannel == 32 else {
            stop()
            return false
        }
        meter.configure(sampleRate: format.mSampleRate)

        let meter = self.meter
        var procID: AudioDeviceIOProcID?
        let status = AudioDeviceCreateIOProcIDWithBlock(&procID, agg, ioQueue) { _, input, inputTime, _, _ in
            meter.process(input, time: inputTime)
        }
        guard status == noErr, let procID else {
            stop()
            return false
        }
        ioProcID = procID

        guard AudioDeviceStart(agg, procID) == noErr else {
            stop()
            return false
        }
        isRunning = true
        return true
    }

    func stop() {
        if aggregateID != kAudioObjectUnknown {
            if let ioProcID {
                AudioDeviceStop(aggregateID, ioProcID)
                AudioDeviceDestroyIOProcID(aggregateID, ioProcID)
            }
            AudioHardwareDestroyAggregateDevice(aggregateID)
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
        }
        ioProcID = nil
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        tapID = AudioObjectID(kAudioObjectUnknown)
        isRunning = false
        _ = meter.drain()
    }

    /// Every slice of audio (one per IO buffer, ~10 ms) since the last call, oldest first.
    func drain() -> [AudioChunk] {
        meter.drain()
    }

    /// How long until audio sent to the default output device is actually heard, in seconds:
    /// device + stream latency, safety offset and one IO buffer. ~0.17 s for AirPods,
    /// ~0.01-0.03 s for built-in speakers.
    static func outputLatency() -> Double {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var device = AudioObjectID(kAudioObjectUnknown)
        guard read(system, kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, &device),
              device != kAudioObjectUnknown else { return 0 }
        var latency: UInt32 = 0
        var safety: UInt32 = 0
        var buffer: UInt32 = 0
        var rate: Float64 = 0
        _ = read(device, kAudioDevicePropertyLatency, kAudioObjectPropertyScopeOutput, &latency)
        _ = read(device, kAudioDevicePropertySafetyOffset, kAudioObjectPropertyScopeOutput, &safety)
        _ = read(device, kAudioDevicePropertyBufferFrameSize, kAudioObjectPropertyScopeGlobal, &buffer)
        _ = read(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, &rate)

        var streamLatency: UInt32 = 0
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreams,
            mScope: kAudioObjectPropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        if AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size) == noErr, size > 0 {
            var streams = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
            if AudioObjectGetPropertyData(device, &address, 0, nil, &size, &streams) == noErr, let first = streams.first {
                _ = read(first, kAudioStreamPropertyLatency, kAudioObjectPropertyScopeGlobal, &streamLatency)
            }
        }
        guard rate > 0 else { return 0 }
        let frames = Double(latency) + Double(safety) + Double(buffer) + Double(streamLatency)
        return min(0.5, frames / rate)
    }

    private static func read<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
                                _ scope: AudioObjectPropertyScope, _ value: inout T) -> Bool {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
        var size = UInt32(MemoryLayout<T>.size)
        return withUnsafeMutablePointer(to: &value) {
            AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0) == noErr
        }
    }

    // MARK: - Core Audio lookups

    private static func spotifyProcessObjects() -> [AudioObjectID] {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        let system = AudioObjectID(kAudioObjectSystemObject)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return [] }
        return ids.filter { stringProperty(kAudioProcessPropertyBundleID, of: $0)?.hasPrefix("com.spotify.client") == true }
    }

    private static func defaultOutputDeviceUID() -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultSystemOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr,
              device != kAudioObjectUnknown else { return nil }
        return stringProperty(kAudioDevicePropertyDeviceUID, of: device)
    }

    private static func tapFormat(_ tap: AudioObjectID) -> AudioStreamBasicDescription? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        var format = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        guard AudioObjectGetPropertyData(tap, &address, 0, nil, &size, &format) == noErr else { return nil }
        return format
    }

    private static func stringProperty(_ selector: AudioObjectPropertySelector, of object: AudioObjectID) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr else { return nil }
        return value?.takeRetainedValue() as String?
    }
}

/// One IO buffer's worth of Spotify's audio, reduced to two numbers.
struct AudioChunk {
    /// Host time (mach units) the audio was captured at.
    let hostTime: UInt64
    /// RMS loudness, 0...1.
    let level: Float
    /// RMS of the bass (< ~150 Hz), 0...1.
    let bass: Float
    /// False for pure digital silence.
    let nonZero: Bool
}

/// Reduces audio buffers to timestamped loudness numbers. `process` runs on the
/// real-time audio queue; `drain` runs on the main thread.
private final class Meter: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(initialState: [AudioChunk]())
    // Filter state: only touched on the audio queue.
    private var lowpassCoefficient: Float = 0.02
    private var low1: Float = 0
    private var low2: Float = 0

    init() {
        lock.withLock { $0.reserveCapacity(512) }
    }

    func configure(sampleRate: Double) {
        // Two cascaded one-pole low-passes at ~150 Hz isolate the kick and bass.
        let rate = sampleRate > 0 ? sampleRate : 48_000
        lowpassCoefficient = Float(1 - exp(-2 * Double.pi * 150 / rate))
        low1 = 0
        low2 = 0
    }

    func process(_ input: UnsafePointer<AudioBufferList>, time: UnsafePointer<AudioTimeStamp>) {
        let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
        // The tap's stream is the last one in the aggregate device's input.
        guard let buffer = buffers.last, let data = buffer.mData else { return }
        let channels = max(1, Int(buffer.mNumberChannels))
        let samples = Int(buffer.mDataByteSize) / MemoryLayout<Float>.size
        let frames = samples / channels
        guard frames > 0 else { return }

        let floats = data.assumingMemoryBound(to: Float.self)
        var squares: Double = 0
        var bassSquares: Double = 0
        var nonZero = false
        let a = lowpassCoefficient
        for frame in 0..<frames {
            var mono: Float = 0
            for channel in 0..<channels { mono += floats[frame * channels + channel] }
            mono /= Float(channels)
            if mono != 0 { nonZero = true }
            low1 += a * (mono - low1)
            low2 += a * (low1 - low2)
            squares += Double(mono * mono)
            bassSquares += Double(low2 * low2)
        }

        let stamp = time.pointee
        let hostTime = stamp.mFlags.contains(.hostTimeValid) ? stamp.mHostTime : AudioGetCurrentHostTime()
        let chunk = AudioChunk(
            hostTime: hostTime,
            level: min(1, Float((squares / Double(frames)).squareRoot())),
            bass: min(1, Float((bassSquares / Double(frames)).squareRoot())),
            nonZero: nonZero)
        lock.withLock { chunks in
            if chunks.count >= 512 { chunks.removeFirst(chunks.count - 511) }
            chunks.append(chunk)
        }
    }

    func drain() -> [AudioChunk] {
        lock.withLock { chunks -> [AudioChunk] in
            let out = chunks
            chunks.removeAll(keepingCapacity: true)
            return out
        }
    }
}
