import AVFoundation
import Foundation

func desktopText(_ en: String, _ zh: String) -> String {
    UserDefaults.standard.string(forKey: "interfaceLanguage") == "zh" ? zh : en
}

@MainActor
final class LiveRecorder {
    enum State: String { case idle, starting, recording, paused, stopping }

    private(set) var state = State.idle {
        didSet { onChange?() }
    }
    private(set) var title = ""
    private(set) var meetingID = ""
    private var engine: AVAudioEngine?
    private var systemCapture: AnyObject?
    private var systemPCM: SystemPCM?
    private var socket: URLSessionWebSocketTask?
    private var frames: AsyncStream<Data>.Continuation?
    private var sender: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private var inputObserver: NSObjectProtocol?
    var onChange: (() -> Void)?
    var onEvent: (([String: Any]) -> Void)?

    func start(at url: URL, options: [String: Any]) async throws -> String {
        guard state == .idle else { throw Failure(desktopText("Wait for the current recording to finish.", "请等待录音或声音检查结束")) }
        title = options["title"] as? String ?? ""
        state = .starting
        do {
            guard await AVCaptureDevice.requestAccess(for: .audio) else {
                throw Failure(desktopText("Allow Meeting Room in System Settings → Privacy & Security → Microphone.", "请在系统设置 → 隐私与安全性 → 麦克风中授权 Meeting Room"))
            }
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0,
                  let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                                          channels: 1, interleaved: true),
                  let converter = AVAudioConverter(from: format, to: pcm) else {
                throw Failure(desktopText("Could not read microphone audio.", "无法读取麦克风音频"))
            }
            let mix: SystemPCM?
            if options["systemAudio"] as? Bool == true {
                guard #available(macOS 14.2, *) else { throw Failure(desktopText("System audio recording requires macOS 14.2 or later.", "采集系统声音需要 macOS 14.2 或更新版本")) }
                let samples = SystemPCM()
                systemCapture = try SystemAudio.start(output: pcm, receive: samples.append)
                systemPCM = samples
                mix = samples
            } else {
                mix = nil
            }
            let ws = URLSession.shared.webSocketTask(with: url)
            socket = ws
            ws.resume()
            armTimeout(ws, seconds: 12)
            var requestBody = options
            requestBody.removeValue(forKey: "systemAudio")
            requestBody["type"] = "start"
            let request = try JSONSerialization.data(withJSONObject: requestBody)
            try await ws.send(.string(String(decoding: request, as: UTF8.self)))
            let reply = try await response(from: ws)
            guard reply["type"] as? String == "started", let id = reply["meetingId"] as? String else {
                throw Failure(reply["error"] as? String ?? desktopText("The server could not start recording.", "服务未能开始录音"))
            }
            watchdog?.cancel()
            meetingID = id
            let (stream, continuation) = AsyncStream.makeStream(of: Data.self, bufferingPolicy: .bufferingOldest(64))
            frames = continuation
            self.engine = engine
            let capture = PCMConversion(converter: converter, outputFormat: pcm, onError: {
                continuation.finish()
            }) { samples in
                let data = mix?.mix(samples) ?? Data(buffer: samples)
                if case .dropped = continuation.yield(data) { continuation.finish() }
            }
            input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
                capture.append(buffer)
            }
            inputObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
            ) { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.state == .recording || self.state == .paused else { return }
                    self.stop()
                    self.emitError(desktopText("The audio device changed. Saving the recording.", "音频设备已变更，正在保存已录制的内容"))
                }
            }
            mix?.setEnabled(true)
            try engine.start()
            state = .recording
            sender = Task { [weak self] in
                guard let self else { return }
                do {
                    var lastVoiceEvent = Date.distantPast
                    for await data in stream {
                        if Date().timeIntervalSince(lastVoiceEvent) >= 1,
                           data.withUnsafeBytes({ $0.bindMemory(to: Int16.self).contains { abs(Int($0)) > 655 } }) {
                            lastVoiceEvent = Date()
                            self.onEvent?(["voice": true])
                        }
                        try await ws.send(.data(data))
                    }
                } catch {
                    self.finish(error: desktopText("The recording server disconnected. Check the saved recording.", "与录音服务的连接中断，请检查已保存的录音"))
                    return
                }
                self.stop()
                do {
                    try await self.requestStop(on: ws, at: url, meetingID: id)
                    self.finish()
                } catch {
                    self.finish(error: error.localizedDescription)
                }
            }
            emitState()
            return id
        } catch {
            reset()
            throw error
        }
    }

    func pause() {
        guard state == .recording else { return }
        engine?.pause()
        systemPCM?.setEnabled(false)
        state = .paused
        emitState()
    }

    func resume() throws {
        guard state == .paused else { return }
        try engine?.start()
        systemPCM?.setEnabled(true)
        state = .recording
        emitState()
    }

    func stop() {
        guard state == .recording || state == .paused else { return }
        state = .stopping
        emitState()
        stopCapture()
        frames?.finish()
        if let socket { armTimeout(socket, seconds: 12) }
    }

    private func stopCapture() {
        if let inputObserver { NotificationCenter.default.removeObserver(inputObserver) }
        inputObserver = nil
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        systemPCM?.setEnabled(false)
        systemCapture = nil
        systemPCM = nil
    }

    private func armTimeout(_ socket: URLSessionWebSocketTask, seconds: UInt64) {
        watchdog?.cancel()
        watchdog = Task {
            do {
                try await Task.sleep(nanoseconds: seconds * 1_000_000_000)
                socket.cancel(with: .goingAway, reason: nil)
            } catch {}
        }
    }

    private func response(from socket: URLSessionWebSocketTask) async throws -> [String: Any] {
        guard case .string(let value) = try await socket.receive(),
              let object = try JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: Any] else {
            throw Failure(desktopText("Unexpected response from the recording server.", "录音服务返回了无法识别的响应"))
        }
        return object
    }

    func requestStop(on socket: URLSessionWebSocketTask, at liveURL: URL, meetingID: String) async throws {
        let unconfirmed = Failure(desktopText("Could not confirm that recording ended. Check the meeting details.",
                                              "未能确认录音已结束，请在会议详情中检查录音"))
        let reply: [String: Any]
        do {
            try await socket.send(.string("{\"type\":\"stop\"}"))
            reply = try await response(from: socket)
        } catch {
            // The server can hand off the audio and close before the final reply arrives.
            // Only reconcile after every audio frame has been sent.
            guard await Self.stopAccepted(at: liveURL, meetingID: meetingID) else { throw unconfirmed }
            return
        }
        guard reply["type"] as? String == "stopped", reply["meetingId"] as? String == meetingID else {
            if let message = reply["error"] as? String, !message.isEmpty { throw Failure(message) }
            throw unconfirmed
        }
    }

    static func stopAccepted(at liveURL: URL, meetingID: String, session: URLSession = .shared) async -> Bool {
        guard var endpoint = URLComponents(url: liveURL, resolvingAgainstBaseURL: false) else { return false }
        endpoint.scheme = liveURL.scheme == "wss" ? "https" : "http"
        guard let base = endpoint.url?.deletingLastPathComponent() else { return false }
        let url = base.appendingPathComponent("meetings").appendingPathComponent(meetingID)
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        guard let (data, response) = try? await session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let meeting = result["meeting"] as? [String: Any],
              meeting["id"] as? String == meetingID else { return false }
        switch meeting["status"] as? String {
        case "recording": return meeting["liveState"] as? String == "finalizing"
        case "completed": return meeting["hasAudio"] as? Bool == true
        default: return false
        }
    }

    private func reset() {
        watchdog?.cancel()
        watchdog = nil
        stopCapture()
        frames?.finish()
        frames = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        sender = nil
        meetingID = ""
        title = ""
        state = .idle
    }

    private func finish(error: String? = nil) {
        let id = meetingID
        reset()
        if let error { emitError(error) }
        onEvent?(["state": State.idle.rawValue, "meetingId": id])
    }

    private func emitState() {
        onEvent?(["state": state.rawValue, "meetingId": meetingID])
    }

    func emitError(_ message: String) {
        onEvent?(["error": message])
    }
}

struct Failure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

// The converter is owned by the installed input tap and runs on its audio queue.
final class PCMConversion: @unchecked Sendable {
    let converter: AVAudioConverter
    let outputFormat: AVAudioFormat
    let onError: () -> Void
    let receive: (UnsafeBufferPointer<Int16>) -> Void

    init(converter: AVAudioConverter, outputFormat: AVAudioFormat,
         onError: @escaping () -> Void = {}, receive: @escaping (UnsafeBufferPointer<Int16>) -> Void) {
        self.converter = converter
        self.outputFormat = outputFormat
        self.onError = onError
        self.receive = receive
    }

    func append(_ input: AVAudioPCMBuffer) {
        let ratio = outputFormat.sampleRate / input.format.sampleRate
        let capacity = AVAudioFrameCount(ceil(Double(input.frameLength) * ratio)) + 32
        guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, status in
            status.pointee = supplied ? .noDataNow : .haveData
            defer { supplied = true }
            return supplied ? nil : input
        }
        if status == .error {
            onError()
            return
        }
        guard let samples = output.int16ChannelData?.pointee, output.frameLength > 0 else { return }
        receive(UnsafeBufferPointer(start: samples, count: Int(output.frameLength)))
    }
}

final class SystemPCM {
    private let lock = NSLock()
    private var ring = [Int16](repeating: 0, count: 4096)
    private var head = 0
    private var count = 0
    private var enabled = false

    func setEnabled(_ value: Bool) {
        lock.lock()
        enabled = value
        head = 0
        count = 0
        lock.unlock()
    }

    func append(_ samples: UnsafeBufferPointer<Int16>) {
        lock.lock()
        defer { lock.unlock() }
        guard enabled else { return }
        for sample in samples.suffix(ring.count) {
            ring[(head + count) % ring.count] = sample
            if count == ring.count { head = (head + 1) % ring.count } else { count += 1 }
        }
    }

    func mix(_ mic: UnsafeBufferPointer<Int16>) -> Data {
        var result = Data(buffer: mic)
        lock.lock()
        defer { lock.unlock() }
        let available = min(count, mic.count)
        result.withUnsafeMutableBytes { raw in
            let output = raw.bindMemory(to: Int16.self)
            for index in 0..<available {
                let local = Int(mic[index])
                let remote = Int(ring[(head + index) % ring.count])
                output[index] = Int16(clamping: local + remote)
            }
        }
        head = (head + available) % ring.count
        count -= available
        return result
    }
}
