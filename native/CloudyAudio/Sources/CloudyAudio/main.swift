//
//  CloudyAudio
//
//  Captures SYSTEM audio only (meeting output / other participants) and streams
//  it to stdout as raw PCM.
//
//  Primary backend: a Core Audio process tap (macOS 14.2+). ScreenCaptureKit
//  silently excludes Apple's call daemons (`avconferenced` for FaceTime,
//  `callservicesd` for Continuity calls) and delivers digital silence for them.
//  A HAL-level global tap hears every process that reaches the output device,
//  daemons included. ScreenCaptureKit remains the fallback when the tap cannot
//  be created.
//
//  stdout protocol (binary only, never text):
//      repeat: [UInt32 LE byteLength][Int16 LE samples...]
//      byteLength is always even and < 1 MiB.
//      Audio is always 16 000 Hz, mono, signed 16-bit little-endian.
//
//  stderr carries all logs. The microphone is never captured.
//

import AVFoundation
import CoreAudio
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

// MARK: - Constants

let targetSampleRate: Double = 16_000

let targetChannelCount: AVAudioChannelCount = 1

/// Largest payload we emit per frame: 256 000 samples = 512 000 bytes (< 1 MiB).
let maxSamplesPerFrame = 256_000

// MARK: - Logging (stderr only)

func log(_ message: String) {
    let line = "[CloudyAudio] " + message + "\n"
    if let data = line.data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

func fail(_ message: String, code: Int32) -> Never {
    log("error: " + message)
    exit(code)
}

// MARK: - stdout writer

/// Writes exactly `count` bytes, retrying on partial writes and EINTR.
func writeAll(_ base: UnsafeRawPointer, _ count: Int) -> Bool {
    var written = 0
    while written < count {
        let result = Darwin.write(STDOUT_FILENO, base + written, count - written)
        if result > 0 {
            written += result
            continue
        }
        if result < 0 && errno == EINTR { continue }
        if result < 0 && errno == EAGAIN {
            usleep(500)
            continue
        }
        return false
    }
    return true
}

// MARK: - PCM output

/// Converts and emits 16 kHz mono Int16 frames. Every callback that feeds it
/// runs on `queue`, so the AVAudioConverter state is never touched concurrently.
final class PCMOutput {
    let queue = DispatchQueue(label: "cloudy.audio.samples", qos: .userInitiated)

    private let format: AVAudioFormat
    private var converter: AVAudioConverter?
    private var converterInputFormat: AVAudioFormat?
    private var announcedConversion = false
    private(set) var totalFrames: Int = 0
    private(set) var totalBytes: Int = 0

    init() {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: targetSampleRate,
            channels: targetChannelCount,
            interleaved: true
        ) else {
            fail("could not create the 16 kHz mono Int16 output format", code: 10)
        }
        self.format = format
    }

    /// Must be called on `queue`.
    func process(_ buffer: AVAudioPCMBuffer) {
        emit(samples: samples16(from: buffer))
    }

    private func samples16(from buffer: AVAudioPCMBuffer) -> [Int16] {
        let inputFormat = buffer.format

        // Already what we want (1 channel => layout is irrelevant here).
        if inputFormat.commonFormat == .pcmFormatInt16,
           inputFormat.sampleRate == targetSampleRate,
           inputFormat.channelCount == targetChannelCount,
           let channel = buffer.int16ChannelData?[0] {
            return Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
        }

        return resample(buffer)
    }

    private func resample(_ input: AVAudioPCMBuffer) -> [Int16] {
        if converter == nil || converterInputFormat != input.format {
            guard let created = AVAudioConverter(from: input.format, to: format) else {
                log("cannot build AVAudioConverter for \(input.format)")
                return []
            }
            created.sampleRateConverterQuality = AVAudioQuality.medium.rawValue
            converter = created
            converterInputFormat = input.format
            if !announcedConversion {
                announcedConversion = true
                log(
                    "converting \(input.format.sampleRate) Hz / \(input.format.channelCount) ch / "
                        + "\(input.format.commonFormat == .pcmFormatFloat32 ? "Float32" : "other") "
                        + "-> 16000 Hz mono Int16"
                )
            }
        }
        guard let converter = converter else { return [] }

        let ratio = targetSampleRate / input.format.sampleRate
        let capacity = AVAudioFrameCount(Double(input.frameLength) * ratio) + 2048
        guard let outputBuffer = AVAudioPCMBuffer(
            pcmFormat: format,
            frameCapacity: max(capacity, 1)
        ) else { return [] }

        var collected: [Int16] = []
        collected.reserveCapacity(Int(capacity))

        var consumedInput = false
        for _ in 0..<8 {
            outputBuffer.frameLength = 0
            var conversionError: NSError?
            let status = converter.convert(to: outputBuffer, error: &conversionError) { _, outStatus in
                if consumedInput {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumedInput = true
                outStatus.pointee = .haveData
                return input
            }

            if let conversionError = conversionError {
                log("audio conversion failed: \(conversionError.localizedDescription)")
                break
            }

            if outputBuffer.frameLength > 0, let channel = outputBuffer.int16ChannelData?[0] {
                collected.append(
                    contentsOf: UnsafeBufferPointer(start: channel, count: Int(outputBuffer.frameLength))
                )
            }

            if status != .haveData { break }
        }

        return collected
    }

    private func emit(samples: [Int16]) {
        guard !samples.isEmpty else { return }

        var offset = 0
        while offset < samples.count {
            let count = min(samples.count - offset, maxSamplesPerFrame)
            guard count > 0 else { break }

            let byteLength = UInt32(count * 2) // always even, < 1 MiB
            let headerWritten = withUnsafeBytes(of: byteLength.littleEndian) { raw -> Bool in
                guard let base = raw.baseAddress else { return false }
                return writeAll(base, raw.count)
            }
            guard headerWritten else {
                log("stdout closed while writing frame header")
                exit(6)
            }

            let payloadWritten = samples.withUnsafeBufferPointer { buffer -> Bool in
                guard let base = buffer.baseAddress else { return false }
                return writeAll(UnsafeRawPointer(base + offset), count * 2)
            }
            guard payloadWritten else {
                log("stdout closed while writing audio frame")
                exit(6)
            }

            offset += count
            totalFrames += count
            totalBytes += count * 2 + 4
        }
    }
}

// MARK: - Core Audio tap backend

/// Captures every process's audio at the HAL level (macOS 14.2+). This is the
/// only backend that hears FaceTime (`avconferenced`) and Continuity calls
/// (`callservicesd`), which ScreenCaptureKit excludes.
@available(macOS 14.2, *)
final class CoreAudioTapBackend {
    private let output: PCMOutput
    private let controlQueue = DispatchQueue(label: "cloudy.audio.tap.control")
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private var listenerInstalled = false
    private var listenerBlock: AudioObjectPropertyListenerBlock?
    private var rateListenerInstalled = false
    private var rateListenerBlock: AudioObjectPropertyListenerBlock?
    private var currentRate: Double = 0
    private var currentChannels: AVAudioChannelCount = 0
    private var rateTimer: DispatchSourceTimer?
    private var stopping = false
    private var retryWorkItem: DispatchWorkItem?

    init(output: PCMOutput) {
        self.output = output
    }

    /// Starts the tap synchronously. Returns false if it could not be created so
    /// the caller can fall back to ScreenCaptureKit.
    func start() -> Bool {
        var ok = false
        controlQueue.sync {
            self.stopping = false
            self.installOutputDeviceListener()
            self.installRateTimer()
            ok = self.startTap()
        }
        return ok
    }

    func stop() {
        controlQueue.sync {
            self.stopping = true
            self.retryWorkItem?.cancel()
            self.retryWorkItem = nil
            self.rateTimer?.cancel()
            self.rateTimer = nil
            self.stopTap()
            self.removeOutputDeviceListener()
        }
    }

    // MARK: Setup / teardown (controlQueue only)

    private func startTap() -> Bool {
        guard let device = defaultOutputDevice() else {
            log("Core Audio tap: no default output device")
            return false
        }

        var excluded: [AudioObjectID] = []
        if let ownProcess = processObjectID(pid: getpid()) {
            excluded.append(ownProcess)
        }

        let description = CATapDescription(stereoGlobalTapButExcludeProcesses: excluded)
        description.name = "StackyAI System Audio"
        description.isPrivate = true
        description.muteBehavior = CATapMuteBehavior.unmuted

        var newTapID = AudioObjectID(kAudioObjectUnknown)
        var status = AudioHardwareCreateProcessTap(description, &newTapID)
        guard status == noErr, newTapID != kAudioObjectUnknown else {
            log("Core Audio tap: AudioHardwareCreateProcessTap failed (OSStatus \(status))")
            return false
        }
        tapID = newTapID

        guard let format = tapFormat(tapID: newTapID) else {
            log("Core Audio tap: could not read the tap stream format")
            stopTap()
            return false
        }

        let aggregateDescription: [String: Any] = [
            kAudioAggregateDeviceNameKey: "StackyAI System Audio",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey: device.uid,
            kAudioAggregateDeviceSubDeviceListKey: [
                [kAudioSubDeviceUIDKey: device.uid],
            ],
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: false,
            kAudioAggregateDeviceTapListKey: [
                [
                    kAudioSubTapUIDKey: description.uuid.uuidString,
                    kAudioSubTapDriftCompensationKey: true,
                ],
            ],
        ]

        var newAggregateID = AudioObjectID(kAudioObjectUnknown)
        status = AudioHardwareCreateAggregateDevice(
            aggregateDescription as CFDictionary,
            &newAggregateID
        )
        guard status == noErr, newAggregateID != kAudioObjectUnknown else {
            log("Core Audio tap: AudioHardwareCreateAggregateDevice failed (OSStatus \(status))")
            stopTap()
            return false
        }
        aggregateID = newAggregateID

        // A tap's advertised format is not the rate it actually delivers: a
        // Bluetooth headset in a call (HFP) runs at 16 or 24 kHz while the tap
        // still says 48 kHz. The aggregate's nominal sample rate is the real
        // rate, so use it for the input format. Reading this wrong made call
        // audio play 3x slow and never transcribe.
        let deviceRate = aggregateNominalRate(deviceID: newAggregateID) ?? format.sampleRate
        var ioASBD = format.streamDescription.pointee
        ioASBD.mSampleRate = deviceRate > 0 ? deviceRate : format.sampleRate
        guard let ioFormat = AVAudioFormat(streamDescription: &ioASBD) else {
            log("Core Audio tap: unsupported aggregate input format")
            stopTap()
            return false
        }
        if ioFormat.sampleRate != format.sampleRate {
            log(
                "tap says \(format.sampleRate) Hz but the output device runs at "
                    + "\(ioFormat.sampleRate) Hz — capturing at the device rate"
            )
        }
        currentRate = ioFormat.sampleRate
        currentChannels = ioFormat.channelCount
        installAggregateRateListener(deviceID: newAggregateID)

        var newProcID: AudioDeviceIOProcID?
        let queue = output.queue
        let pcmOutput = output
        let diagnostics = TapDiagnostics(format: ioFormat)
        status = AudioDeviceCreateIOProcIDWithBlock(&newProcID, newAggregateID, queue) {
            _, inputData, _, _, _ in
            CoreAudioTapBackend.handleTapInput(
                inputData,
                format: ioFormat,
                output: pcmOutput,
                diagnostics: diagnostics
            )
        }
        guard status == noErr, let procID = newProcID else {
            log("Core Audio tap: AudioDeviceCreateIOProcIDWithBlock failed (OSStatus \(status))")
            stopTap()
            return false
        }
        ioProcID = procID

        status = AudioDeviceStart(newAggregateID, procID)
        guard status == noErr else {
            log("Core Audio tap: AudioDeviceStart failed (OSStatus \(status))")
            stopTap()
            return false
        }

        log(
            "capturing system audio via Core Audio tap (\(ioFormat.sampleRate) Hz / "
                + "\(ioFormat.channelCount) ch on \(device.uid)) -> 16000 Hz mono Int16LE on stdout"
        )
        return true
    }

    private func stopTap() {
        removeAggregateRateListener()
        if let procID = ioProcID, aggregateID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateID, procID)
            AudioDeviceDestroyIOProcID(aggregateID, procID)
        }
        ioProcID = nil

        if aggregateID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggregateID)
            aggregateID = kAudioObjectUnknown
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
    }

    // MARK: Output rate changes (Bluetooth HFP switches, etc.)

    private func installAggregateRateListener(deviceID: AudioObjectID) {
        removeAggregateRateListener()
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self = self, !self.stopping else { return }
            log("output sample rate changed — rebuilding system audio tap")
            self.stopTap()
            if !self.startTap() {
                self.scheduleRetry()
            }
        }
        let status = AudioObjectAddPropertyListenerBlock(deviceID, &address, controlQueue, block)
        if status == noErr {
            rateListenerInstalled = true
            rateListenerBlock = block
        } else {
            log("could not observe aggregate sample rate changes (OSStatus \(status))")
        }
    }

    private func removeAggregateRateListener() {
        guard rateListenerInstalled, let block = rateListenerBlock, aggregateID != kAudioObjectUnknown else {
            rateListenerInstalled = false
            rateListenerBlock = nil
            return
        }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectRemovePropertyListenerBlock(aggregateID, &address, controlQueue, block)
        rateListenerInstalled = false
        rateListenerBlock = nil
    }

    private func installRateTimer() {
        let timer = DispatchSource.makeTimerSource(queue: controlQueue)
        timer.schedule(deadline: .now() + 2.0, repeating: 2.0)
        timer.setEventHandler { [weak self] in
            guard let self = self, !self.stopping, self.aggregateID != kAudioObjectUnknown else { return }
            guard let rate = self.aggregateNominalRate(deviceID: self.aggregateID), rate > 0 else { return }
            if abs(rate - self.currentRate) > 0.5 {
                log("output sample rate is now \(rate) Hz (was \(self.currentRate)) — rebuilding tap")
                self.stopTap()
                if !self.startTap() {
                    self.scheduleRetry()
                }
            }
        }
        timer.resume()
        rateTimer = timer
    }

    private func aggregateNominalRate(deviceID: AudioObjectID) -> Double? {
        var rate: Float64 = 0
        var size = UInt32(MemoryLayout<Float64>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &rate)
        guard status == noErr, rate > 0 else { return nil }
        return rate
    }

    // MARK: Default output changes

    private func installOutputDeviceListener() {
        guard !listenerInstalled else { return }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self = self, !self.stopping else { return }
            log("default output device changed — rebuilding system audio tap")
            self.stopTap()
            if !self.startTap() {
                self.scheduleRetry()
            }
        }
        let status = AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            controlQueue,
            block
        )
        if status == noErr {
            listenerInstalled = true
            listenerBlock = block
        } else {
            log("could not observe output device changes (OSStatus \(status))")
        }
    }

    private func removeOutputDeviceListener() {
        guard listenerInstalled, let block = listenerBlock else { return }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectRemovePropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            controlQueue,
            block
        )
        listenerInstalled = false
        listenerBlock = nil
    }

    private func scheduleRetry() {
        guard !stopping else { return }
        retryWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self = self, !self.stopping else { return }
            self.stopTap()
            if !self.startTap() {
                self.scheduleRetry()
            }
        }
        retryWorkItem = item
        controlQueue.asyncAfter(deadline: .now() + 1.0, execute: item)
    }

    // MARK: Core Audio helpers

    private func defaultOutputDevice() -> (id: AudioObjectID, uid: String)? {
        var deviceID = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            0,
            nil,
            &size,
            &deviceID
        )
        guard status == noErr, deviceID != kAudioObjectUnknown else { return nil }

        var uid: Unmanaged<CFString>?
        var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var uidAddress = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        status = AudioObjectGetPropertyData(deviceID, &uidAddress, 0, nil, &uidSize, &uid)
        guard status == noErr, let cfUID = uid?.takeRetainedValue() else { return nil }
        return (deviceID, cfUID as String)
    }

    private func processObjectID(pid: pid_t) -> AudioObjectID? {
        var pidValue = pid
        var processID = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            UInt32(MemoryLayout<pid_t>.size),
            &pidValue,
            &size,
            &processID
        )
        guard status == noErr, processID != kAudioObjectUnknown else { return nil }
        return processID
    }

    private func tapFormat(tapID: AudioObjectID) -> AVAudioFormat? {
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &asbd)
        guard status == noErr, let format = AVAudioFormat(streamDescription: &asbd) else {
            return nil
        }
        return format
    }

    /// Runs on `output.queue`.
    private static func handleTapInput(
        _ inputData: UnsafePointer<AudioBufferList>,
        format: AVAudioFormat,
        output: PCMOutput,
        diagnostics: TapDiagnostics
    ) {
        let source = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inputData))
        guard let first = source.first, first.mData != nil else {
            diagnostics.recordEmpty()
            return
        }

        let bytesPerFrame = max(Int(format.streamDescription.pointee.mBytesPerFrame), 1)
        let frames = Int(first.mDataByteSize) / bytesPerFrame
        guard frames > 0 else {
            diagnostics.recordEmpty()
            return
        }
        diagnostics.record(frames: frames, source: source)

        guard let buffer = AVAudioPCMBuffer(
            pcmFormat: format,
            frameCapacity: AVAudioFrameCount(frames)
        ) else { return }
        buffer.frameLength = AVAudioFrameCount(frames)

        let destination = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
        if source.count == destination.count {
            for index in 0..<source.count {
                guard let src = source[index].mData, let dst = destination[index].mData else {
                    continue
                }
                let count = min(Int(source[index].mDataByteSize), Int(destination[index].mDataByteSize))
                memcpy(dst, src, count)
            }
        } else if source.count == 1, let src = source[0].mData {
            // Unusual layout: copy what fits into the first destination buffer.
            guard let dst = destination.first?.mData else { return }
            let count = min(Int(source[0].mDataByteSize), Int(destination[0].mDataByteSize))
            memcpy(dst, src, count)
        } else {
            return
        }

        output.process(buffer)
    }
}

/// Logs what the tap actually delivers so silent-permission / silent-route
/// failures are visible instead of looking healthy.
final class TapDiagnostics {
    private let format: AVAudioFormat
    private var buffers = 0
    private var nonZeroBuffers = 0
    private var lastReportBuffers = 0
    private var lastReportNonZero = 0
    private var announced = false

    init(format: AVAudioFormat) {
        self.format = format
    }

    func recordEmpty() {
        buffers += 1
        reportIfNeeded()
    }

    func record(frames: Int, source: UnsafeMutableAudioBufferListPointer) {
        buffers += 1
        var nonSilent = false
        let channel = source[0]
        if let raw = channel.mData, format.commonFormat == .pcmFormatFloat32 {
            let samples = raw.assumingMemoryBound(to: Float32.self)
            let count = Int(channel.mDataByteSize) / MemoryLayout<Float32>.size
            let stride = max(count / 256, 1)
            var index = 0
            while index < count {
                if abs(samples[index]) > 1e-6 {
                    nonSilent = true
                    break
                }
                index += stride
            }
        }
        if nonSilent { nonZeroBuffers += 1 }
        if !announced {
            announced = true
            log(
                "tap input: \(format.sampleRate) Hz / \(format.channelCount) ch / "
                    + "\(format.commonFormat == .pcmFormatFloat32 ? "Float32" : "other"), "
                    + "\(source.count) buffer(s), first \(frames) frames, "
                    + "\(channel.mDataByteSize) bytes, audible=\(nonSilent)"
            )
        }
        reportIfNeeded()
    }

    private func reportIfNeeded() {
        guard buffers - lastReportBuffers >= 1500 else { return }
        let dropped = buffers - lastReportBuffers
        let loud = nonZeroBuffers - lastReportNonZero
        lastReportBuffers = buffers
        lastReportNonZero = nonZeroBuffers
        log(
            "tap stats: \(buffers) buffers total, last \(dropped) buffers had "
                + "\(loud) non-silent (\(nonZeroBuffers)/\(buffers) overall)"
        )
    }
}

// MARK: - ScreenCaptureKit fallback backend

final class ScreenCaptureBackend: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {

    private let output: PCMOutput
    private var stream: SCStream?

    init(output: PCMOutput) {
        self.output = output
        super.init()
    }

    func start() {
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
            if let error = error {
                if isScreenRecordingDenied(error) {
                    log(
                        "error: screen recording permission denied - grant it in System Settings > "
                            + "Privacy & Security > Screen & System Audio Recording, then relaunch CloudyAI"
                    )
                    exit(2)
                }
                log("cannot read shareable content: \(error.localizedDescription)")
                exit(3)
            }
            guard let content = content else {
                log("no shareable content returned")
                exit(3)
            }
            guard let display = content.displays.first else {
                log("no capturable display found")
                exit(3)
            }
            self.startStream(display: display)
        }
    }

    private func startStream(display: SCDisplay) {
        // Exclude only our own windows from the (throwaway) video.
        let filter = SCContentFilter(display: display, excludingWindows: [])

        let config = SCStreamConfiguration()

        // System audio only. The microphone is never requested.
        config.capturesAudio = true
        config.sampleRate = Int(targetSampleRate)
        config.channelCount = Int(targetChannelCount)
        config.excludesCurrentProcessAudio = true
        if #available(macOS 15.0, *) {
            config.captureMicrophone = false
        }

        // Minimal video so the stream reliably starts. Frames are discarded.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.queueDepth = 3
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.showsCursor = false
        config.scalesToFit = false

        let stream = SCStream(filter: filter, configuration: config, delegate: self)

        do {
            try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: output.queue)
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: output.queue)
        } catch {
            log("failed to attach stream outputs: \(error.localizedDescription)")
            exit(4)
        }

        self.stream = stream
        stream.startCapture { error in
            if let error = error {
                if isScreenRecordingDenied(error) {
                    log(
                        "error: screen recording permission denied - grant it in System Settings > "
                            + "Privacy & Security > Screen & System Audio Recording, then relaunch CloudyAI"
                    )
                    exit(2)
                }
                log("startCapture failed: \(error.localizedDescription)")
                exit(5)
            }
            log("capturing system audio via ScreenCaptureKit -> 16000 Hz mono Int16LE on stdout")
        }
    }

    /// Stops the stream synchronously (bounded wait).
    func stop() {
        guard let stream = stream else { return }
        self.stream = nil
        let semaphore = DispatchSemaphore(value: 0)
        stream.stopCapture { error in
            if let error = error {
                log("stopCapture reported: \(error.localizedDescription)")
            }
            semaphore.signal()
        }
        _ = semaphore.wait(timeout: .now() + 2.0)
    }

    // MARK: SCStreamDelegate

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        log("stream stopped with error: \(error.localizedDescription)")
        // Non-zero exit so the parent process can restart the helper.
        exit(7)
    }

    // MARK: SCStreamOutput

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .audio else { return } // discard video
        handleAudio(sampleBuffer)
    }

    private func handleAudio(_ sampleBuffer: CMSampleBuffer) {
        guard CMSampleBufferIsValid(sampleBuffer), CMSampleBufferDataIsReady(sampleBuffer) else { return }

        let frameCount = CMSampleBufferGetNumSamples(sampleBuffer)
        guard frameCount > 0 else { return }

        guard let description = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPointer = CMAudioFormatDescriptionGetStreamBasicDescription(description)
        else {
            log("audio sample buffer had no format description")
            return
        }

        var asbd = asbdPointer.pointee
        guard let inputFormat = makeInputFormat(&asbd) else {
            log("unsupported audio format delivered by the system")
            return
        }

        guard let inputBuffer = AVAudioPCMBuffer(
            pcmFormat: inputFormat,
            frameCapacity: AVAudioFrameCount(frameCount)
        ) else { return }
        inputBuffer.frameLength = AVAudioFrameCount(frameCount)

        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer,
            at: 0,
            frameCount: Int32(frameCount),
            into: inputBuffer.mutableAudioBufferList
        )
        guard status == noErr else {
            log("could not copy PCM data out of the sample buffer (OSStatus \(status))")
            return
        }

        output.process(inputBuffer)
    }

    private func makeInputFormat(_ asbd: inout AudioStreamBasicDescription) -> AVAudioFormat? {
        if let format = AVAudioFormat(streamDescription: &asbd) {
            return format
        }
        // Fallback: the system always delivers Float32 for system audio.
        return AVAudioFormat(
            standardFormatWithSampleRate: asbd.mSampleRate > 0 ? asbd.mSampleRate : targetSampleRate,
            channels: AVAudioChannelCount(max(1, asbd.mChannelsPerFrame))
        )
    }
}

// MARK: - Capture coordinator

final class SystemAudioCapture {
    private let output = PCMOutput()
    private var tap: AnyObject?
    private var screenCapture: ScreenCaptureBackend?

    func start() {
        if #available(macOS 14.2, *) {
            let tapBackend = CoreAudioTapBackend(output: output)
            if tapBackend.start() {
                tap = tapBackend
                return
            }
            log("Core Audio tap could not start — falling back to ScreenCaptureKit")
        }

        let fallback = ScreenCaptureBackend(output: output)
        screenCapture = fallback
        fallback.start()
    }

    func shutdown(code: Int32) -> Never {
        log("stopping capture")
        if #available(macOS 14.2, *), let tapBackend = tap as? CoreAudioTapBackend {
            tapBackend.stop()
        }
        screenCapture?.stop()
        log("stopped (frames=\(output.totalFrames) bytes=\(output.totalBytes))")
        exit(code)
    }
}

// MARK: - Permission

/// True when ScreenCaptureKit refused because Screen & System Audio Recording
/// is not granted. ScreenCaptureKit is the only permission entry point on
/// purpose: asking through CGRequestScreenCaptureAccess as well makes macOS
/// record a second, path-keyed row for the same app in System Settings, which
/// shows up as a duplicate "CloudyAI" with a generic exec icon.
func isScreenRecordingDenied(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.code == -3801 { return true } // SCStreamError.Code.userDeclined
    let text = nsError.localizedDescription.lowercased()
    return text.contains("declined") || text.contains("not authorized") || text.contains("denied")
}

// MARK: - main

/// Everything lives here rather than at top level so the pipeline is a plain
/// local instead of a main-actor global read from the signal queue.
func runHelper() {
    // Never let a closed stdout pipe kill us silently.
    signal(SIGPIPE, SIG_IGN)

    let capture = SystemAudioCapture()

    let signalQueue = DispatchQueue(label: "cloudy.audio.signals")
    var signalSources: [DispatchSourceSignal] = []
    for signum in [SIGTERM, SIGINT] {
        signal(signum, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: signum, queue: signalQueue)
        source.setEventHandler {
            log("received signal \(signum)")
            capture.shutdown(code: 0)
        }
        source.resume()
        signalSources.append(source)
    }

    log("starting up")
    capture.start()

    // Keep the process alive; Core Audio / ScreenCaptureKit drive their own queues.
    RunLoop.main.run()
    withExtendedLifetime(signalSources) {}
}

runHelper()
