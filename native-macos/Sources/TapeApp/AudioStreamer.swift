import AVFoundation
import CoreMedia
import CoreAudio
import Foundation
import ScreenCaptureKit

/// 双轨真实音频采集与直推引擎：
/// - 轨 1 (mic): AVAudioEngine 本地麦克风采集 + 精准重采样至 16 kHz mono float32 PCM
/// - 轨 0 (app): ScreenCaptureKit 采集系统/会议应用音频（硬件直接输出 16 kHz mono float32 PCM）
/// - 通过 localhost WebSocket 按 shared/protocol.md 二进制协议直推给本地 Python 后端，完全不经过 JS 线程
final class AudioStreamer: NSObject, SCStreamOutput, @unchecked Sendable {
    enum CaptureMode {
        case dual      // 系统/会议音频 + 本地麦克风
        case micOnly   // 仅本地麦克风（面对面场景）
        case appOnly   // 仅系统播放音频
    }

    private let backendWSURL: URL
    private let session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 86400
        cfg.timeoutIntervalForResource = 86400
        return URLSession(configuration: cfg)
    }()
    private var webSocketTask: URLSessionWebSocketTask?

    private let audioEngine = AVAudioEngine()
    private var microphoneTapInstalled = false
    private let microphoneQueue = DispatchQueue(label: "com.tape.audio.microphone")
    // Requests and deadlines are managed by the main thread. Hardware runs on microphoneQueue.
    private var microphoneRequest: UUID?
    private var systemTrackStarting = false
    private var scStream: SCStream?
    private let sendQueue = DispatchQueue(label: "com.tape.audio.send")
    private let sampleQueue = DispatchQueue(label: "com.tape.audio.sc")
    private let stateLock = NSLock()

    private var startTimeUptime: TimeInterval = 0
    private var _isCapturing = false
    private var _captureGeneration: UInt64 = 0
    private var isPaused = false
    private var micEnabled = true
    private var appEnabled = true

    private var micPending = [Float]()
    private var appPending = [Float]()
    private var micFrameStartMs: UInt64?
    private var appFrameStartMs: UInt64?
    private var reportedWSError = false
    private var previewOnly = false
    private var activeStreamId = ""
    private var activeResumeMeetingId: String?
    private var isReconnecting = false
    private var reconnectAttempts = 0
    private var reconnectBuffer = [Data]()
    private let maxReconnectFrames = 32 // ~8s per track (500ms * 16 frames * 2 tracks)
    private var selectedMicrophone: AudioDeviceID?
    private var selectedApplication: String?
    private var previewLastReport = [UInt8: UInt64]()

    var onStatusEvent: ((_ kind: String, _ message: String) -> Void)?

    var isCapturing: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _isCapturing
    }

    private func currentGeneration() -> UInt64 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _captureGeneration
    }

    private func installStream(_ stream: SCStream, generation: UInt64) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard _isCapturing && _captureGeneration == generation else { return false }
        scStream = stream
        return true
    }

    private func takeSCStream() -> SCStream? {
        stateLock.lock()
        defer { stateLock.unlock() }
        let s = self.scStream
        self.scStream = nil
        return s
    }

    private func beginGeneration() -> (started: Bool, generation: UInt64) {
        stateLock.lock()
        defer { stateLock.unlock() }
        if _isCapturing {
            return (false, _captureGeneration)
        }
        _isCapturing = true
        _captureGeneration &+= 1
        return (true, _captureGeneration)
    }

    private func endGeneration() -> UInt64 {
        stateLock.lock()
        defer { stateLock.unlock() }
        _isCapturing = false
        _captureGeneration &+= 1
        return _captureGeneration
    }

    func currentElapsedMs() -> UInt64 {
        let elapsed = ProcessInfo.processInfo.systemUptime - startTimeUptime
        return UInt64(max(0, elapsed * 1000.0))
    }

    private func updateTrackGate(track: String, enabled: Bool) {
        sendQueue.sync {
            if track == "mic" {
                if !enabled && self.micEnabled { self.flushPendingLocked(trackId: 1) }
                self.micEnabled = enabled
            } else {
                if !enabled && self.appEnabled { self.flushPendingLocked(trackId: 0) }
                self.appEnabled = enabled
            }
        }
    }

    private func hasSystemStream(_ candidate: SCStream? = nil) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return candidate.map { scStream === $0 } ?? (scStream != nil)
    }

    func setTrackEnabled(track: String, enabled: Bool, completion: @escaping (Bool) -> Void) {
        guard isCapturing else { completion(false); return }
        let generation = currentGeneration()
        if !enabled {
            updateTrackGate(track: track, enabled: false)
            if track == "mic" {
                stopMicrophoneCapture()
            } else if let stream = takeSCStream() {
                Task { try? await stream.stopCapture() }
            }
            completion(false)
        } else if track == "mic" {
            openMicrophone(generation: generation) { [weak self] error in
                guard let self else { return }
                self.updateTrackGate(track: "mic", enabled: error == nil)
                if let error { self.emitStatus("source_unavailable", error.localizedDescription) }
                completion(error == nil)
            }
        } else if hasSystemStream() {
            updateTrackGate(track: track, enabled: true)
            completion(true)
        } else if !systemTrackStarting {
            systemTrackStarting = true
            Task { @MainActor [weak self] in
                guard let self else { return }
                defer { self.systemTrackStarting = false }
                do {
                    try await self.startSystemAudioCapture(generation: generation)
                    guard self.currentGeneration() == generation else { return }
                    self.updateTrackGate(track: track, enabled: true)
                    completion(true)
                } catch {
                    guard self.currentGeneration() == generation else { return }
                    self.emitStatus("source_unavailable", self.localizedSystemCaptureError(error).localizedDescription)
                    completion(false)
                }
            }
        }
    }

    func changeMicrophone(_ device: AudioDeviceID?) {
        let enabled = sendQueue.sync { micEnabled }
        selectedMicrophone = device
        guard enabled, isCapturing else { return }
        setTrackEnabled(track: "mic", enabled: false) { _ in }
        setTrackEnabled(track: "mic", enabled: true) { [weak self] enabled in
            self?.emitStatus("track_state", "mic:\(enabled ? "on" : "off")")
        }
    }

    func changeApplication(_ application: String?) {
        let enabled = sendQueue.sync { appEnabled }
        selectedApplication = application
        guard enabled, isCapturing else { return }
        updateTrackGate(track: "app", enabled: false)
        let old = takeSCStream()
        let generation = currentGeneration()
        Task { @MainActor [weak self] in
            try? await old?.stopCapture()
            guard let self, self.currentGeneration() == generation else { return }
            self.setTrackEnabled(track: "app", enabled: true) { [weak self] enabled in
                self?.emitStatus("track_state", "app:\(enabled ? "on" : "off")")
            }
        }
    }

    func setPaused(_ paused: Bool) {
        sendQueue.async { [weak self] in
            guard let self else { return }
            if paused && !self.isPaused {
                // 暂停前先冲刷未满 500ms 的残留样本，再通知后端立即封口当前在说轮次
                self.flushPendingLocked(trackId: 1)
                self.flushPendingLocked(trackId: 0)
                self.isPaused = true
                self.sendControlMessageLocked(["type": "audio.pause"])
            } else if !paused && self.isPaused {
                self.micPending.removeAll(keepingCapacity: true)
                self.appPending.removeAll(keepingCapacity: true)
                self.micFrameStartMs = nil
                self.appFrameStartMs = nil
                self.isPaused = false
                self.sendControlMessageLocked(["type": "audio.resume"])
            }
        }
    }

    init(wsURL: URL = URL(string: "ws://127.0.0.1:18920/ws/audio/default")!) {
        self.backendWSURL = wsURL
        super.init()
    }

    func start(mode: CaptureMode, resumeMeetingId: String? = nil,
               microphone: AudioDeviceID? = nil, application: String? = nil,
               preview: Bool = false, completion: @escaping (Result<Void, Error>) -> Void) {
        let (started, generation) = beginGeneration()
        if !started { return }

        self.startTimeUptime = ProcessInfo.processInfo.systemUptime
        self.selectedMicrophone = microphone
        self.selectedApplication = application
        let streamId = UUID().uuidString
        let task = preview ? nil : session.webSocketTask(with: backendWSURL)
        sendQueue.sync {
            self.previewOnly = preview
            self.previewLastReport.removeAll()
            self.activeStreamId = streamId
            self.activeResumeMeetingId = resumeMeetingId
            self.isReconnecting = false
            self.reconnectAttempts = 0
            self.reconnectBuffer.removeAll(keepingCapacity: true)
            self.webSocketTask = task
            self.isPaused = true
            self.micEnabled = false
            self.appEnabled = false
            self.micPending.removeAll(keepingCapacity: true)
            self.appPending.removeAll(keepingCapacity: true)
            self.micFrameStartMs = nil
            self.appFrameStartMs = nil
            self.reportedWSError = false
        }
        if let task {
            task.resume()
            pumpReceive(on: task, generation: generation)
        }

        let finish: (Bool, Bool, Error?) -> Void = { [weak self] micActive, appActive, error in
            guard let self, self.currentGeneration() == generation else { return }
            guard micActive || appActive else {
                let failure = error ?? Self.microphoneError(4, "所选音源未能启动")
                self.stop()
                self.emitStatus("capture_failed", failure.localizedDescription)
                completion(.failure(failure))
                return
            }
            self.sendQueue.sync {
                var control: [String: Any] = ["type": "audio.start", "streamId": streamId]
                if let resumeMeetingId { control["resumeMeetingId"] = resumeMeetingId }
                self.sendControlMessageLocked(control)
                self.isPaused = false
            }
            self.emitStatus("track_state", "mic:\(micActive ? "on" : "off")")
            self.emitStatus("track_state", "app:\(appActive ? "on" : "off")")
            let label = appActive && micActive ? "系统音频和麦克风" : appActive ? "系统音频" : "麦克风"
            self.emitStatus("capture_started", "正在录制\(label)")
            if let error { self.emitStatus("source_unavailable", error.localizedDescription) }
            completion(.success(()))
        }

        let startSystem: (Bool, Error?) -> Void = { [weak self] micActive, micError in
            guard let self, self.currentGeneration() == generation else { return }
            if mode == .micOnly {
                finish(micActive, false, micError)
                return
            }

            self.systemTrackStarting = true
            Task { @MainActor in
                defer { self.systemTrackStarting = false }
                do {
                    try await self.startSystemAudioCapture(generation: generation)
                    guard self.currentGeneration() == generation else { return }
                    self.updateTrackGate(track: "app", enabled: true)
                    finish(micActive, true, micError)
                } catch {
                    let systemError = self.localizedSystemCaptureError(error)
                    let combined = micError.map {
                        Self.microphoneError(7, "\($0.localizedDescription)；\(systemError.localizedDescription)")
                    }
                    finish(micActive, false, combined ?? systemError)
                }
            }
        }

        if mode == .appOnly {
            startSystem(false, nil)
        } else {
            openMicrophone(generation: generation) { [weak self] error in
                guard let self else { return }
                if error == nil { self.updateTrackGate(track: "mic", enabled: true) }
                startSystem(error == nil, error)
            }
        }
    }

    private static func microphoneError(_ code: Int, _ message: String) -> NSError {
        NSError(domain: "TapeAudio", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private func localizedSystemCaptureError(_ error: Error) -> Error {
        if (error as? SCStreamError)?.code == .userDeclined {
            return Self.microphoneError(8, "macOS 拒绝了系统音频采集。仅此音源需要在「录屏与系统录音」中授权，改选麦克风可单独录制。")
        }
        return Self.microphoneError(9, "系统音频启动失败：\(error.localizedDescription)")
    }

    private func openMicrophone(generation: UInt64, completion: @escaping (Error?) -> Void) {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: break
        case .notDetermined:
            completion(Self.microphoneError(10, "麦克风尚未授权。请在 Mashi「权限与隐私」中单独申请麦克风权限。"))
            return
        default:
            completion(Self.microphoneError(11, "macOS 拒绝了麦克风访问。请在系统「麦克风」权限中检查 Mashi。"))
            return
        }
        guard microphoneRequest == nil else { return }
        let request = UUID()
        microphoneRequest = request
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self, self.microphoneRequest == request else { return }
            self.stopMicrophoneCapture()
            completion(Self.microphoneError(12, "麦克风已获授权，但系统音频输入设备初始化超时。"))
        }

        microphoneQueue.async { [weak self] in
            guard let self, self.currentGeneration() == generation else { return }
            let error: Error?
            do {
                if !self.audioEngine.isRunning { try self.startMicrophoneCapture(generation: generation) }
                error = nil
            } catch let failure {
                self.stopMicrophoneOnHardwareQueue()
                error = failure
            }
            DispatchQueue.main.async {
                guard self.microphoneRequest == request, self.currentGeneration() == generation else { return }
                self.microphoneRequest = nil
                completion(error)
            }
        }
    }

    private func stopMicrophoneCapture() {
        microphoneRequest = nil
        microphoneQueue.async { [weak self] in self?.stopMicrophoneOnHardwareQueue() }
    }

    private func stopMicrophoneOnHardwareQueue() {
        if microphoneTapInstalled {
            audioEngine.inputNode.removeTap(onBus: 0)
            microphoneTapInstalled = false
        }
        if audioEngine.isRunning { audioEngine.stop() }
    }

    func stop() {
        _ = endGeneration()

        stopMicrophoneCapture()

        if let stream = takeSCStream() {
            Task {
                try? await stream.stopCapture()
            }
        }

        // 停止采集后，在 sendQueue 上冲刷尾部未满 500ms 的样本，发送 audio.end 再关闭 WS
        sendQueue.async { [weak self] in
            guard let self else { return }
            let ws = self.webSocketTask
            self.webSocketTask = nil
            self.isReconnecting = false
            self.reconnectAttempts = 0
            self.reconnectBuffer.removeAll(keepingCapacity: true)

            guard let ws else {
                self.micPending.removeAll()
                self.appPending.removeAll()
                self.micFrameStartMs = nil
                self.appFrameStartMs = nil
                return
            }

            let group = DispatchGroup()
            if !self.isPaused {
                self.flushPendingLocked(trackId: 1, wsOverride: ws, group: group)
                self.flushPendingLocked(trackId: 0, wsOverride: ws, group: group)
            } else {
                self.micPending.removeAll()
                self.appPending.removeAll()
                self.micFrameStartMs = nil
                self.appFrameStartMs = nil
            }
            self.sendControlMessageLocked(["type": "audio.end"], wsOverride: ws, group: group)

            DispatchQueue.global(qos: .utility).async {
                _ = group.wait(timeout: .now() + 0.35)
                ws.cancel(with: .normalClosure, reason: nil)
            }
        }
    }

    // MARK: - 轨 1: 本地麦克风（AVAudioEngine -> 16 kHz mono float32）
    private func startMicrophoneCapture(generation: UInt64) throws {
        let inputNode = audioEngine.inputNode
        if var device = selectedMicrophone ?? AudioDevices.defaultInput(), let unit = inputNode.audioUnit {
            let status = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global,
                                              0, &device, UInt32(MemoryLayout<AudioDeviceID>.size))
            guard status == noErr else { throw Self.microphoneError(14, "所选麦克风无法启用") }
        }
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            throw Self.microphoneError(13, "麦克风已获授权，但当前输入设备没有可用的录音格式。")
        }
        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 16000,
            channels: 1,
            interleaved: false
        ) else {
            throw NSError(domain: "TapeAudio", code: 1, userInfo: [NSLocalizedDescriptionKey: "无法创建 16kHz 目标音频格式"])
        }

        guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
            throw NSError(domain: "TapeAudio", code: 2, userInfo: [NSLocalizedDescriptionKey: "无法初始化麦克风重采样器"])
        }

        let frameChunkSize = 8000 // 每 500ms 发送一帧（与后端流式窗口匹配）

        if microphoneTapInstalled { inputNode.removeTap(onBus: 0) }
        inputNode.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { [weak self] buffer, _ in
            guard let self, self.currentGeneration() == generation else { return }
            let arrivalMs = self.currentElapsedMs()
            let ratio = targetFormat.sampleRate / inputFormat.sampleRate
            let outFrames = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outFrames) else { return }

            var consumed = false
            var convError: NSError?
            let status = converter.convert(to: outBuf, error: &convError) { _, outStatus in
                if consumed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumed = true
                outStatus.pointee = .haveData
                return buffer
            }
            if status == .error || convError != nil { return }

            guard let channelData = outBuf.floatChannelData?[0] else { return }
            let count = Int(outBuf.frameLength)
            if count == 0 { return }

            let durationMs = UInt64(count / 16)
            let bufferStartMs = arrivalMs > durationMs ? arrivalMs - durationMs : 0
            let samples = Array(UnsafeBufferPointer(start: channelData, count: count))

            self.sendQueue.async { [weak self] in
                guard let self, self.currentGeneration() == generation, !self.isPaused, self.micEnabled else { return }
                if self.micPending.isEmpty {
                    self.micFrameStartMs = bufferStartMs
                }
                self.micPending.append(contentsOf: samples)
                while self.micPending.count >= frameChunkSize {
                    let slice = Array(self.micPending.prefix(frameChunkSize))
                    self.micPending.removeFirst(frameChunkSize)
                    let ts = self.micFrameStartMs ?? bufferStartMs
                    self.sendBinaryFrameLocked(trackId: 1, timestampMs: ts, samples: slice)
                    if self.micPending.isEmpty {
                        self.micFrameStartMs = nil
                    } else {
                        self.micFrameStartMs = ts + UInt64(frameChunkSize / 16)
                    }
                }
            }
        }

        microphoneTapInstalled = true
        audioEngine.prepare()
        try audioEngine.start()
    }

    // MARK: - 轨 0: 系统/会议应用音频（ScreenCaptureKit -> 16 kHz mono float32）
    private func startSystemAudioCapture(generation: UInt64) async throws {
        let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard currentGeneration() == generation else { return }
        guard let display = shareable.displays.first else {
            throw NSError(domain: "TapeAudio", code: 3, userInfo: [NSLocalizedDescriptionKey: "未找到可用显示器以挂载音频采集"])
        }

        let filter: SCContentFilter
        if let selectedApplication, !selectedApplication.isEmpty {
            let bundleIds = Set(selectedApplication.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) })
            let apps = shareable.applications.filter { bundleIds.contains($0.bundleIdentifier) }
            guard !apps.isEmpty else {
                throw NSError(domain: "TapeAudio", code: 14, userInfo: [NSLocalizedDescriptionKey: "找不到所选会议应用"])
            }
            filter = SCContentFilter(display: display, including: apps, exceptingWindows: [])
        } else {
            filter = SCContentFilter(display: display, excludingWindows: [])
        }
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = !previewOnly || selectedApplication != nil
        config.sampleRate = 16000
        config.channelCount = 1
        // 最小化视频开销（只取音频）
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 2)

        let stream = SCStream(filter: filter, configuration: config, delegate: nil)
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: sampleQueue)
        try await stream.startCapture()

        // 若异步启动期间已调用 stop()，立刻回收避免泄露后台 SCStream
        if !installStream(stream, generation: generation) {
            try? await stream.stopCapture()
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid, isCapturing, hasSystemStream(stream) else { return }
        guard let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }

        let arrivalMs = currentElapsedMs()

        var lengthAtOffset = 0
        var totalLength = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        let status = CMBlockBufferGetDataPointer(
            blockBuffer,
            atOffset: 0,
            lengthAtOffsetOut: &lengthAtOffset,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        )
        guard status == kCMBlockBufferNoErr, totalLength >= MemoryLayout<Float>.size else { return }

        let floatCount = totalLength / MemoryLayout<Float>.size
        let samples: [Float]
        if lengthAtOffset >= totalLength, let ptr = dataPointer {
            samples = ptr.withMemoryRebound(to: Float.self, capacity: floatCount) { floatPtr in
                Array(UnsafeBufferPointer(start: floatPtr, count: floatCount))
            }
        } else {
            // 非连续 CMBlockBuffer：使用 CMBlockBufferCopyDataBytes 安全拷出完整样本，防止越界读取
            var copyBuf = [Float](repeating: 0, count: floatCount)
            let copyStatus = copyBuf.withUnsafeMutableBytes { rawBuf in
                CMBlockBufferCopyDataBytes(
                    blockBuffer,
                    atOffset: 0,
                    dataLength: floatCount * MemoryLayout<Float>.size,
                    destination: rawBuf.baseAddress!
                )
            }
            guard copyStatus == kCMBlockBufferNoErr else { return }
            samples = copyBuf
        }

        let durationMs = UInt64(samples.count / 16)
        let bufferStartMs = arrivalMs > durationMs ? arrivalMs - durationMs : 0
        let frameChunkSize = 8000 // 500ms @ 16kHz

        sendQueue.async { [weak self] in
            guard let self, self.isCapturing, !self.isPaused, self.appEnabled else { return }
            if self.appPending.isEmpty {
                self.appFrameStartMs = bufferStartMs
            }
            self.appPending.append(contentsOf: samples)
            while self.appPending.count >= frameChunkSize {
                let slice = Array(self.appPending.prefix(frameChunkSize))
                self.appPending.removeFirst(frameChunkSize)
                let ts = self.appFrameStartMs ?? bufferStartMs
                self.sendBinaryFrameLocked(trackId: 0, timestampMs: ts, samples: slice)
                if self.appPending.isEmpty {
                    self.appFrameStartMs = nil
                } else {
                    self.appFrameStartMs = ts + UInt64(frameChunkSize / 16)
                }
            }
        }
    }

    // MARK: - 尾部冲刷与协议发送（均在 sendQueue 内执行）
    private func flushPendingLocked(
        trackId: UInt8,
        wsOverride: URLSessionWebSocketTask? = nil,
        group: DispatchGroup? = nil
    ) {
        if trackId == 1 {
            guard !micPending.isEmpty else { return }
            let tail = micPending
            let ts = micFrameStartMs ?? currentElapsedMs()
            micPending.removeAll(keepingCapacity: true)
            micFrameStartMs = nil
            sendBinaryFrameLocked(trackId: 1, timestampMs: ts, samples: tail, wsOverride: wsOverride, group: group)
        } else {
            guard !appPending.isEmpty else { return }
            let tail = appPending
            let ts = appFrameStartMs ?? currentElapsedMs()
            appPending.removeAll(keepingCapacity: true)
            appFrameStartMs = nil
            sendBinaryFrameLocked(trackId: 0, timestampMs: ts, samples: tail, wsOverride: wsOverride, group: group)
        }
    }

    private func sendControlMessageLocked(
        _ payload: [String: Any],
        wsOverride: URLSessionWebSocketTask? = nil,
        group: DispatchGroup? = nil
    ) {
        guard let ws = wsOverride ?? webSocketTask,
              let jsonData = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: jsonData, encoding: .utf8) else { return }
        group?.enter()
        ws.send(.string(text)) { [weak self] error in
            if let error {
                self?.reportSendErrorOnce(error)
            }
            group?.leave()
        }
    }

    // MARK: - 按 shared/protocol.md 打包并直推二进制帧（携带首样本采集时间戳）
    private func sendBinaryFrameLocked(
        trackId: UInt8,
        timestampMs: UInt64,
        samples: [Float],
        wsOverride: URLSessionWebSocketTask? = nil,
        group: DispatchGroup? = nil
    ) {
        if previewOnly && wsOverride == nil {
            guard timestampMs >= (previewLastReport[trackId] ?? 0) + 120 else { return }
            previewLastReport[trackId] = timestampMs
            let power = samples.reduce(Float(0)) { $0 + $1 * $1 }
            let rms = min(1, sqrt(power / Float(max(samples.count, 1))) * 4.5)
            var real = 0.0
            var imaginary = 0.0
            for (index, value) in samples.enumerated() {
                let phase = 2 * Double.pi * 660 * Double(index) / 16000
                real += Double(value) * cos(phase)
                imaginary += Double(value) * sin(phase)
            }
            let tone = hypot(real, imaginary) * 2 / Double(max(samples.count, 1))
            emitStatus("preview_level", "\(trackId == 0 ? "app" : "mic"):\(rms):\(tone)")
            return
        }
        var tsLE = timestampMs.littleEndian

        var data = Data(capacity: 9 + samples.count * 4)
        data.append(trackId)
        withUnsafeBytes(of: &tsLE) { data.append(contentsOf: $0) }
        samples.withUnsafeBufferPointer { buf in
            data.append(contentsOf: UnsafeRawBufferPointer(buf))
        }

        if wsOverride == nil && isReconnecting {
            enqueueReconnectFrameLocked(data)
            return
        }
        guard let ws = wsOverride ?? webSocketTask else {
            if wsOverride == nil && !previewOnly && isCapturing {
                enqueueReconnectFrameLocked(data)
            }
            return
        }

        let gen = currentGeneration()
        group?.enter()
        ws.send(.data(data)) { [weak self] error in
            if let error {
                self?.handleWebSocketFailure(error, failedTask: ws, generation: gen, failedFrame: wsOverride == nil ? data : nil)
            }
            group?.leave()
        }
    }

    private func enqueueReconnectFrameLocked(_ data: Data) {
        reconnectBuffer.append(data)
        if reconnectBuffer.count > maxReconnectFrames {
            reconnectBuffer.removeFirst(reconnectBuffer.count - maxReconnectFrames)
        }
    }

    private func pumpReceive(on task: URLSessionWebSocketTask, generation: UInt64) {
        // URLSessionWebSocketTask only processes incoming WebSocket Ping/Pong control frames while a receive() is pending.
        task.receive { [weak self] result in
            guard let self, self.currentGeneration() == generation else { return }
            switch result {
            case .success:
                self.pumpReceive(on: task, generation: generation)
            case .failure(let error):
                self.handleWebSocketFailure(error, failedTask: task, generation: generation, failedFrame: nil)
            }
        }
    }

    private func handleWebSocketFailure(
        _ error: Error,
        failedTask: URLSessionWebSocketTask,
        generation: UInt64,
        failedFrame: Data?
    ) {
        sendQueue.async { [weak self] in
            guard let self, self.currentGeneration() == generation, self.isCapturing, !self.previewOnly else { return }
            if let failedFrame {
                self.enqueueReconnectFrameLocked(failedFrame)
            }
            guard self.webSocketTask === failedTask || self.webSocketTask == nil else { return }
            if self.isReconnecting { return }

            let delays: [TimeInterval] = [0.5, 1.2, 2.0]
            if self.reconnectAttempts < delays.count {
                let attempt = self.reconnectAttempts
                self.reconnectAttempts += 1
                self.isReconnecting = true
                self.webSocketTask?.cancel(with: .goingAway, reason: nil)
                self.webSocketTask = nil
                let delay = delays[attempt]
                self.sendQueue.asyncAfter(deadline: .now() + delay) { [weak self] in
                    self?.attemptReconnectLocked(generation: generation)
                }
                return
            }
            self.reportSendErrorOnceLocked(error)
        }
    }

    private func attemptReconnectLocked(generation: UInt64) {
        guard currentGeneration() == generation, isCapturing, !previewOnly else { return }
        let newTask = session.webSocketTask(with: backendWSURL)
        self.webSocketTask = newTask
        newTask.resume()
        pumpReceive(on: newTask, generation: generation)

        var reattach: [String: Any] = ["type": "audio.reattach", "streamId": activeStreamId]
        if let resumeId = activeResumeMeetingId {
            reattach["resumeMeetingId"] = resumeId
        }
        guard let jsonData = try? JSONSerialization.data(withJSONObject: reattach),
              let text = String(data: jsonData, encoding: .utf8) else { return }

        newTask.send(.string(text)) { [weak self] error in
            guard let self else { return }
            self.sendQueue.async { [weak self] in
                guard let self, self.currentGeneration() == generation, self.webSocketTask === newTask else { return }
                if let error {
                    self.isReconnecting = false
                    self.handleWebSocketFailure(error, failedTask: newTask, generation: generation, failedFrame: nil)
                    return
                }
                self.isReconnecting = false
                self.reconnectAttempts = 0
                let buffered = self.reconnectBuffer
                self.reconnectBuffer.removeAll(keepingCapacity: true)
                for frame in buffered {
                    newTask.send(.data(frame)) { [weak self] sendErr in
                        if let sendErr {
                            self?.handleWebSocketFailure(sendErr, failedTask: newTask, generation: generation, failedFrame: frame)
                        }
                    }
                }
            }
        }
    }

    private func reportSendErrorOnce(_ error: Error) {
        sendQueue.async { [weak self] in
            self?.reportSendErrorOnceLocked(error)
        }
    }

    private func reportSendErrorOnceLocked(_ error: Error) {
        guard !reportedWSError else { return }
        reportedWSError = true
        isReconnecting = false
        emitStatus("ws_error", "音频推流通道异常：\(error.localizedDescription)")
        DispatchQueue.global(qos: .userInitiated).async {
            self.stop()
        }
    }

    private func emitStatus(_ kind: String, _ message: String) {
        guard let cb = onStatusEvent else { return }
        DispatchQueue.main.async {
            cb(kind, message)
        }
    }
}
