import AVFoundation
import Foundation

// No hardware, user data or sleeping. Exercise the actual input lifetimes,
// 16 kHz timeline, route-change debounce, retry and pause handling.
@main
enum RecordingAudioTests {
    @MainActor static func main() throws {
        var now = 0.0
        var mics = [AudioPort]()
        var outputs = [AudioPort]()
        var frames = [[Int16]]()
        var warnings = [String]()
        var noMic = false
        var noOutput = false
        let audio = RecordingAudio(systemAudio: true, deliver: { data in
            frames.append(data.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) })
        }, clock: { now }, factory: { source, port in
            switch source {
            case .microphone:
                mics.append(port)
                if noMic { throw Failure("mic busy") }
            case .system:
                outputs.append(port)
                if noOutput { throw Failure("output busy") }
            }
            return NSObject()
        })
        audio.onWarning = { warnings.append($0) }
        func send(_ port: AudioPort, _ value: Int16, count: Int = 1600) {
            [Int16](repeating: value, count: count).withUnsafeBufferPointer(port.append)
        }
        func expect(_ value: Int16, count: Int = 1600) {
            precondition(frames.last == [Int16](repeating: value, count: count))
        }

        try audio.prepare()
        send(outputs[0], 200)
        send(mics[0], 500)
        precondition(frames.isEmpty)
        audio.begin()
        for _ in 0..<12 {
            now += 0.1
            mics[0].configurationChanged()
            send(outputs[0], 200)
            send(mics[0], 0)
            audio.tick()
            expect(200)
        }
        precondition(mics.count == 1 && outputs.count == 1 && warnings.isEmpty)

        // Input callbacks stop while Zoom keeps playing through the system tap.
        noMic = true
        mics[0].configurationChanged()
        for _ in 0..<4 {
            now += 0.1
            send(outputs[0], 700)
            audio.tick()
        }
        expect(700, count: 6400)
        precondition(mics.count == 2)
        let before = frames.count
        send(mics[0], 100)
        send(mics[1], 200)
        precondition(frames.count == before)
        for _ in 0..<24 {
            now += 0.1
            send(outputs[0], 700)
            audio.tick()
            expect(700)
        }
        precondition(warnings.count == 1 && !warnings[0].isEmpty)
        precondition(mics.count <= 5)
        noMic = false
        now += 1.1
        audio.tick()
        now += 0.1
        send(outputs[0], 300)
        send(mics.last!, 100)
        mics[0].invalidate()
        audio.tick()
        expect(400)
        precondition(warnings == [warnings[0], ""] && outputs.count == 1)

        // Output route changes must not tear down a healthy microphone.
        let current = mics.last!
        noOutput = true
        outputs[0].invalidate()
        for _ in 0..<25 {
            now += 0.1
            send(outputs[0], 999)
            send(current, 100)
            audio.tick()
            expect(100)
        }
        precondition(mics.last === current && warnings.count == 3)
        noOutput = false
        for _ in 0..<12 {
            now += 0.1
            send(current, 100)
            audio.tick()
        }
        precondition(warnings.last == "")
        send(outputs.last!, 5)
        send(current, 100)
        expect(105)

        // The same teardown is used for pause and manual stop.
        current.invalidate()
        audio.stop()
        let stopped = (frames.count, mics.count, outputs.count)
        now += 120
        current.configurationChanged()
        send(current, 123)
        send(outputs.last!, 300)
        audio.tick()
        precondition(stopped == (frames.count, mics.count, outputs.count))
        audio.begin()
        now += 0.1
        send(mics.last!, 80)
        expect(80)
        precondition(mics.last !== current)
        audio.stop()

        // No notification, no second input, no callback at all.
        let micOnly = RecordingAudio(systemAudio: false, deliver: { _ in }, clock: { now },
            factory: { source, port in
                precondition(source == .microphone)
                mics.append(port)
                return NSObject()
            })
        try micOnly.prepare()
        micOnly.begin()
        let silent = mics.last!
        now += 1.3
        micOnly.tick()
        precondition(mics.last !== silent)
        micOnly.stop()

        // A late buffer in a new device format must not reach the old converter.
        let f48 = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        let f44 = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1)!
        let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
        var errors = 0
        var converted = 0
        let converter = PCMConversion(converter: AVAudioConverter(from: f48, to: pcm)!, outputFormat: pcm,
                                      onError: { errors += 1 }, receive: { converted += $0.count })
        for format in [f48, f44] {
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096)!
            buffer.frameLength = 4096
            converter.append(buffer)
        }
        precondition(errors == 1 && converted > 0)
        print("Recording device recovery tests passed")
    }
}
