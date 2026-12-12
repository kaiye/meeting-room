import AppKit
import AVFoundation
import CoreAudio

@available(macOS 14.2, *)
final class SystemAudio {
    private var tap = AudioObjectID(kAudioObjectUnknown)
    private var device = AudioObjectID(kAudioObjectUnknown)
    private var proc: AudioDeviceIOProcID?
    private var started = false

    static func start(output: AVAudioFormat, receive: @escaping (UnsafeBufferPointer<Int16>) -> Void) throws -> SystemAudio {
        let capture = SystemAudio()
        let description = CATapDescription(monoGlobalTapButExcludeProcesses: [])
        description.name = "Meeting Room – System audio"
        description.isPrivate = true
        description.muteBehavior = .unmuted
        try check(AudioHardwareCreateProcessTap(description, &capture.tap))

        var address = property(kAudioTapPropertyFormat)
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout.size(ofValue: asbd))
        try check(AudioObjectGetPropertyData(capture.tap, &address, 0, nil, &size, &asbd))
        guard let format = AVAudioFormat(streamDescription: &asbd),
              let converter = AVAudioConverter(from: format, to: output) else {
            throw Failure(desktopText("Could not read the system audio format. Check your output device and try again.", "无法读取系统音频格式。请检查系统输出设备后重试。"))
        }
        let spec: [String: Any] = [
            kAudioAggregateDeviceNameKey: description.name,
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceTapAutoStartKey: false,
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapUIDKey: description.uuid.uuidString,
                kAudioSubTapDriftCompensationKey: true,
            ]],
        ]
        try check(AudioHardwareCreateAggregateDevice(spec as CFDictionary, &capture.device))
        let conversion = PCMConversion(converter: converter, outputFormat: output, receive: receive)
        try check(AudioDeviceCreateIOProcIDWithBlock(&capture.proc, capture.device,
                                                     DispatchQueue(label: "meeting-room.zoom-pcm")) { _, input, _, _, _ in
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: input, deallocator: nil) else { return }
            conversion.append(buffer)
        })
        try check(AudioDeviceStart(capture.device, capture.proc))
        capture.started = true
        return capture
    }

    deinit {
        if let proc {
            if started { AudioDeviceStop(device, proc) }
            AudioDeviceDestroyIOProcID(device, proc)
        }
        if device != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(device) }
        if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
    }

    private static func property(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                   mElement: kAudioObjectPropertyElementMain)
    }

    private static func check(_ status: OSStatus) throws {
        guard status == noErr else {
            throw Failure(desktopText("System audio error (\(status)). Allow Meeting Room in System Settings → Privacy & Security → Screen & System Audio Recording.", "无法采集系统音频（\(status)）。请在系统设置 → 隐私与安全性 → 屏幕与系统音频录制中允许 Meeting Room，再重试。"))
        }
    }
}
