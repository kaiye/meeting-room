import AVFoundation
import Foundation

// One port per device generation. Close it before releasing the device so
// late notifications, converter errors and audio from the old tap are inert.
final class AudioPort: @unchecked Sendable {
    typealias Samples = UnsafeBufferPointer<Int16>
    private let lock = NSLock()
    private let receive: (Samples) -> Void
    private var open = true
    private var changed = false
    private var failed = false
    private var lastFrame: TimeInterval?
    private let clock: () -> TimeInterval

    init(clock: @escaping () -> TimeInterval, receive: @escaping (Samples) -> Void) {
        self.clock = clock
        self.receive = receive
    }

    func append(_ samples: Samples) {
        lock.lock()
        defer { lock.unlock() }
        guard open, !failed, !samples.isEmpty else { return }
        lastFrame = clock()
        changed = false
        receive(samples)
    }

    func configurationChanged() { lock.withLock { changed = true } }
    func invalidate() { lock.withLock { failed = true } }
    func close() { lock.withLock { open = false } }

    func health(at now: TimeInterval, started: TimeInterval, microphone: Bool) -> (restart: Bool, ready: Bool) {
        lock.withLock {
            // A muted mic still delivers frames. A global system tap may be
            // quiet indefinitely, so only explicit tap faults require a restart.
            let age = now - (lastFrame ?? started)
            let stalled = microphone && age >= (changed ? 0.35 : 1.2)
            return (failed || stalled, !failed && !stalled && (!microphone || lastFrame != nil))
        }
    }
}

private final class Microphone {
    private let engine = AVAudioEngine()
    private var observer: NSObjectProtocol?

    init(output: AVAudioFormat, port: AudioPort) throws {
        let input = engine.inputNode
        let hardware = input.inputFormat(forBus: 0)
        let format = input.outputFormat(forBus: 0)
        guard hardware.sampleRate > 0, hardware.channelCount > 0,
              format.sampleRate > 0, format.channelCount > 0,
              let converter = AVAudioConverter(from: format, to: output) else {
            throw Failure(desktopText("Could not read microphone audio.", "无法读取麦克风音频"))
        }
        let capture = PCMConversion(converter: converter, outputFormat: output,
                                    onError: port.invalidate, receive: port.append)
        input.installTap(onBus: 0, bufferSize: 4096, format: nil) { buffer, _ in
            capture.append(buffer)
        }
        observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { _ in port.configurationChanged() }
        try engine.start()
    }

    deinit {
        if let observer {
            NotificationCenter.default.removeObserver(observer)
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
    }
}

// Microphone frames normally drive the mix. While the mic restarts, advance
// the same 16 kHz timeline with the buffered system audio and silence for any
// missing input. The clock and ring are reset at each explicit pause.
private final class RecordingOutput: @unchecked Sendable {
    let system = SystemPCM(capacity: 32_000)
    private let lock = NSLock()
    private var lastOutput: TimeInterval?
    private let deliver: (Data) -> Void
    private let clock: () -> TimeInterval

    init(clock: @escaping () -> TimeInterval, deliver: @escaping (Data) -> Void) {
        self.clock = clock
        self.deliver = deliver
    }

    func enable(_ enabled: Bool) {
        lock.withLock {
            system.setEnabled(enabled)
            lastOutput = enabled ? clock() : nil
        }
    }

    func microphone(_ samples: AudioPort.Samples) {
        lock.withLock {
            guard let last = lastOutput else { return }
            let now = clock()
            let gap = now - last - Double(samples.count) / 16_000
            // A device can resume on its own before the next health check.
            // Flush queued system audio first so it doesn't lag behind the mic.
            if gap > 0.20 { sendSystemOnly(seconds: gap) }
            lastOutput = now
            deliver(system.mix(samples))
        }
    }

    func fillGap(at now: TimeInterval) {
        lock.withLock {
            guard let last = lastOutput, now > last else { return }
            sendSystemOnly(seconds: now - last)
            lastOutput = now
        }
    }

    private func sendSystemOnly(seconds: TimeInterval) {
        // Limit catch-up to the ring capacity after long OS stalls or sleep.
        let frames = Int((min(seconds, 2) * 16_000).rounded())
        guard frames > 0 else { return }
        let silent = [Int16](repeating: 0, count: frames)
        deliver(silent.withUnsafeBufferPointer(system.mix))
    }
}

@MainActor
final class RecordingAudio {
    enum Source { case microphone, system }
    typealias Factory = (Source, AudioPort) throws -> AnyObject
    private final class Track {
        let source: Source
        var device: AnyObject?
        var port: AudioPort?
        var started: TimeInterval = 0
        var nextAttempt: TimeInterval = 0
        var unavailableSince: TimeInterval?

        init(_ source: Source) { self.source = source }

        func close() {
            port?.close()
            port = nil
            device = nil
        }
    }

    private let tracks: [Track]
    private let output: RecordingOutput
    private let clock: () -> TimeInterval
    private let factory: Factory
    private var active = false
    private var warning = ""
    var onWarning: ((String) -> Void)?

    init(systemAudio: Bool, deliver: @escaping (Data) -> Void,
         clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         factory: Factory? = nil) {
        tracks = systemAudio ? [Track(.system), Track(.microphone)] : [Track(.microphone)]
        output = RecordingOutput(clock: clock, deliver: deliver)
        self.clock = clock
        self.factory = factory ?? { source, port in
            guard let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                                          channels: 1, interleaved: true) else {
                throw Failure(desktopText("Invalid audio format.", "音频格式无效"))
            }
            switch source {
            case .microphone: return try Microphone(output: pcm, port: port)
            case .system: return try SystemAudio.start(output: pcm, receive: port.append, onError: port.invalidate)
            }
        }
    }

    private func connect(_ track: Track) throws {
        let receive = track.source == .microphone ? output.microphone : output.system.append
        let port = AudioPort(clock: clock, receive: receive)
        do {
            track.device = try factory(track.source, port)
            track.started = clock()
            track.port = port
        } catch {
            port.close()
            throw error
        }
    }

    // Validate both requested devices before creating the meeting. Audio is
    // discarded until the server acknowledges the live WebSocket session.
    func prepare() throws {
        do {
            for track in tracks { try connect(track) }
        } catch {
            stop()
            throw error
        }
    }

    func begin() {
        active = true
        output.enable(true)
        tick()
    }

    func stop() {
        let wasActive = active
        active = false
        for track in tracks {
            track.close()
            track.nextAttempt = 0
            track.unavailableSince = nil
        }
        if wasActive { output.fillGap(at: clock()) }
        output.enable(false)
        setWarning("")
    }

    func tick() {
        guard active else { return }
        let now = clock()
        var missing = [Source]()
        for track in tracks {
            let mic = track.source == .microphone
            let health = track.port?.health(at: now, started: track.started, microphone: mic)
            if health?.ready == true {
                track.unavailableSince = nil
                continue
            }
            if health?.restart == true { track.close() }
            if track.port == nil && now >= track.nextAttempt {
                track.nextAttempt = now + 1
                try? connect(track)
            }
            let since = track.unavailableSince ?? now
            track.unavailableSince = since
            if mic && (track.port == nil || health?.restart == true || now - since >= 0.35) {
                output.fillGap(at: now)
            }
            if now - since >= 2 { missing.append(track.source) }
        }
        if missing.isEmpty {
            setWarning("")
        } else if missing.count == tracks.count {
            setWarning(desktopText("Audio unavailable. Reconnecting… Check your audio devices.",
                                   "暂时无法采集声音，正在重连。请检查音频设备。"))
        } else if missing.contains(.microphone) {
            setWarning(desktopText("Reconnecting microphone. Only system audio is being recorded.",
                                   "正在重连麦克风，当前仅录制系统声音。"))
        } else {
            setWarning(desktopText("Reconnecting system audio. Only the microphone is being recorded.",
                                   "正在重连系统音频，当前仅录制麦克风。"))
        }
    }

    private func setWarning(_ value: String) {
        guard value != warning else { return }
        warning = value
        onWarning?(value)
    }
}
