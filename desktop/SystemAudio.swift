import AppKit
import AVFoundation
import CoreAudio

@available(macOS 14.2, *)
final class SystemAudio {
    private var tap = AudioObjectID(kAudioObjectUnknown)
    private var device = AudioObjectID(kAudioObjectUnknown)
    private var proc: AudioDeviceIOProcID?
    private var started = false

    private var listeners: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []

    static func start(output: AVAudioFormat, receive: @escaping (UnsafeBufferPointer<Int16>) -> Void,
                      onError: @escaping () -> Void) throws -> SystemAudio {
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
        let conversion = PCMConversion(converter: converter, outputFormat: output, onError: onError, receive: receive)
        try check(AudioDeviceCreateIOProcIDWithBlock(&capture.proc, capture.device,
                                                     DispatchQueue(label: "meeting-room.system-pcm")) { _, input, _, _, _ in
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: input, deallocator: nil) else { return }
            conversion.append(buffer)
        })
        try check(AudioDeviceStart(capture.device, capture.proc))
        capture.started = true
        // Zoom's shared computer sound can switch to a virtual output device.
        // Rebuild only this tap if the output route or its PCM format changes.
        capture.observe(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice, onError)
        capture.observe(capture.tap, kAudioTapPropertyFormat, onError)
        return capture
    }

    private func observe(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector, _ changed: @escaping () -> Void) {
        var address = Self.property(selector)
        let block: AudioObjectPropertyListenerBlock = { _, _ in changed() }
        if AudioObjectAddPropertyListenerBlock(id, &address, .main, block) == noErr {
            listeners.append((id, address, block))
        }
    }

    deinit {
        for (id, property, block) in listeners {
            var address = property
            AudioObjectRemovePropertyListenerBlock(id, &address, .main, block)
        }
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
