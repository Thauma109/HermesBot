import AVFoundation
import Foundation
import Observation

// MARK: - Hardware Voice Capture & Streaming Transcription Controller

@MainActor
@Observable
public final class VoiceInputController {
    public var isRecording: Bool = false
    public var isTranscribing: Bool = false
    public var partialTranscript: String = ""
    public var audioLevel: Float = 0
    public var errorMessage: String?
    public var cachedRetryWAVData: Data?

    private var engine: AVAudioEngine?
    private var capturedPCM = Data()
    private var voiceSession: URLSession?
    private var voiceWS: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var activeAccountId: String?
    private var activeBaseURL: String?
    private var activeProfile: String?
    private var activeProxy: ProxyConfig = ProxyConfig()
    private var onFinalText: ((String) -> Void)?

    public init() {}

    public func startRecording(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig,
        gateway: any DashboardGatewayProtocol,
        onFinal: @escaping (String) -> Void
    ) async {
        guard !isRecording else { return }
        errorMessage = nil
        partialTranscript = ""
        cachedRetryWAVData = nil
        capturedPCM.removeAll(keepingCapacity: true)
        activeAccountId = accountId
        activeBaseURL = baseURL
        activeProfile = profile
        activeProxy = proxy
        onFinalText = onFinal

        // Request microphone permission if needed
        let authorized = await requestMicrophonePermission()
        guard authorized else {
            errorMessage = "未获得麦克风权限，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 Hermes Bot。"
            return
        }

        // Open streaming transcription WebSocket (falls back to offline WAV upload if WS is unavailable)
        if let opened = try? await gateway.openVoiceTranscribeSocket(
            accountId: accountId,
            baseURL: baseURL,
            profile: profile,
            proxy: proxy
        ) {
            self.voiceSession = opened.session
            self.voiceWS = opened.wsTask
            startWSReceiveLoop(ws: opened.wsTask)
        }

        do {
            try startAudioEngineCapture()
            isRecording = true
        } catch {
            cleanupWS()
            errorMessage = "无法启动麦克风采集：\(error.localizedDescription)"
        }
    }

    public func stopAndFinish(gateway: any DashboardGatewayProtocol) async {
        guard isRecording else { return }
        stopAudioEngine()
        isRecording = false
        isTranscribing = true

        let recordedPCM = capturedPCM
        let existingPartial = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)

        if let ws = voiceWS {
            try? await ws.send(.string("{\"type\":\"finish\"}"))
            // Allow brief window for final WS transcript frame
            try? await Task.sleep(nanoseconds: 450_000_000)
            cleanupWS()
        }

        let afterWS = partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        if !afterWS.isEmpty {
            isTranscribing = false
            onFinalText?(afterWS)
            partialTranscript = ""
            return
        }

        // Fallback to REST `/api/audio/transcribe` with encoded 16kHz WAV
        guard !recordedPCM.isEmpty,
              let accountId = activeAccountId,
              let baseURL = activeBaseURL,
              let profile = activeProfile else {
            isTranscribing = false
            if !existingPartial.isEmpty { onFinalText?(existingPartial) }
            return
        }

        let wav = PCMAndWAVEncoder.encodeWAV(pcm16Data: recordedPCM)
        do {
            let transcript = try await gateway.transcribeAudio(
                accountId: accountId,
                baseURL: baseURL,
                profile: profile,
                wavData: wav,
                mimeType: "audio/wav",
                proxy: activeProxy
            )
            let clean = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty {
                cachedRetryWAVData = nil
                onFinalText?(clean)
            } else {
                cachedRetryWAVData = wav
                errorMessage = "未识别到清晰语音，可点击重试转写"
            }
        } catch {
            cachedRetryWAVData = wav
            errorMessage = HermesValidation.redactSecrets(error.localizedDescription)
        }
        isTranscribing = false
    }

    public func retryCachedWAV(gateway: any DashboardGatewayProtocol) async {
        guard let wav = cachedRetryWAVData,
              let accountId = activeAccountId,
              let baseURL = activeBaseURL,
              let profile = activeProfile else { return }
        isTranscribing = true
        errorMessage = nil
        do {
            let transcript = try await gateway.transcribeAudio(
                accountId: accountId,
                baseURL: baseURL,
                profile: profile,
                wavData: wav,
                mimeType: "audio/wav",
                proxy: activeProxy
            )
            let clean = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty {
                cachedRetryWAVData = nil
                onFinalText?(clean)
            }
        } catch {
            errorMessage = HermesValidation.redactSecrets(error.localizedDescription)
        }
        isTranscribing = false
    }

    public func cancel() {
        stopAudioEngine()
        cleanupWS()
        isRecording = false
        isTranscribing = false
        partialTranscript = ""
        audioLevel = 0
        capturedPCM.removeAll(keepingCapacity: false)
    }

    private func startAudioEngineCapture() throws {
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0 else {
            throw HermesError(message: "未检测到可用的音频输入设备")
        }
        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Double(PCMAndWAVEncoder.defaultSampleRate),
            channels: 1,
            interleaved: true
        ),
        let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
            throw HermesError(message: "无法初始化 16kHz PCM 音频转换器")
        }

        let ratio = targetFormat.sampleRate / inputFormat.sampleRate
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
            // Compute simple RMS energy level
            var rms: Float = 0
            if let floatData = buffer.floatChannelData?[0] {
                let count = Int(buffer.frameLength)
                var sum: Float = 0
                for idx in 0..<count {
                    let s = floatData[idx]
                    sum += s * s
                }
                rms = count > 0 ? min(1.0, sqrt(sum / Float(count)) * 4.0) : 0
            }

            let outCapacity = AVAudioFrameCount(max(256, Int(Double(buffer.frameLength) * ratio) + 64))
            guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity) else { return }

            var error: NSError?
            var provided = false
            converter.convert(to: converted, error: &error) { _, outStatus in
                if provided {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                provided = true
                outStatus.pointee = .haveData
                return buffer
            }

            guard error == nil, converted.frameLength > 0, let int16Ptr = converted.int16ChannelData?[0] else { return }
            let byteCount = Int(converted.frameLength) * MemoryLayout<Int16>.size
            let chunk = Data(bytes: int16Ptr, count: byteCount)

            Task { @MainActor [weak self] in
                guard let self, self.isRecording else { return }
                self.audioLevel = rms
                self.capturedPCM.append(chunk)
                if let ws = self.voiceWS {
                    ws.send(.data(chunk)) { _ in }
                }
            }
        }

        engine.prepare()
        try engine.start()
        self.engine = engine
    }

    private func stopAudioEngine() {
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
        audioLevel = 0
    }

    private func startWSReceiveLoop(ws: URLSessionWebSocketTask) {
        receiveTask?.cancel()
        receiveTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let msg = try await ws.receive()
                    let text: String?
                    switch msg {
                    case .string(let s): text = s
                    case .data(let d): text = String(data: d, encoding: .utf8)
                    @unknown default: text = nil
                    }
                    guard let text,
                          let data = text.data(using: .utf8),
                          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
                    let partial = (json["transcript"] as? String) ?? (json["text"] as? String) ?? ""
                    if !partial.isEmpty {
                        await MainActor.run { [weak self] in
                            self?.partialTranscript = partial
                        }
                    }
                } catch {
                    break
                }
            }
        }
    }

    private func cleanupWS() {
        receiveTask?.cancel()
        receiveTask = nil
        voiceWS?.cancel(with: .normalClosure, reason: nil)
        voiceWS = nil
        voiceSession?.invalidateAndCancel()
        voiceSession = nil
    }

    private func requestMicrophonePermission() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return true
        case .notDetermined:
            return await withCheckedContinuation { continuation in
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    continuation.resume(returning: granted)
                }
            }
        default:
            return false
        }
    }
}

// MARK: - Assistant TTS Relay Playback Controller (mirrors useHermesSpeech.ts)

public enum SpeechPlaybackPhase: Equatable, Sendable {
    case idle
    case loading(messageId: String)
    case playing(messageId: String)
    case error(messageId: String, message: String)
}

@MainActor
@Observable
public final class SpeechPlaybackController: NSObject {
    public var phase: SpeechPlaybackPhase = .idle

    private var activeRunToken: UUID?
    private var activeAccountId: String?
    private var activeLoginVersion: UInt64 = 0
    private var activeMessageId: String?
    private var remainingChunks: [String] = []
    private var player: AVAudioPlayer?
    private var fetchTask: Task<Void, Never>?

    public override init() {
        super.init()
    }

    public func isActive(for messageId: String) -> Bool {
        switch phase {
        case .loading(let id), .playing(let id): return id == messageId
        default: return false
        }
    }

    /// Stops playback and deterministically releases AVAudioPlayer when switching accounts or logging out.
    public func stop() {
        activeRunToken = nil
        activeAccountId = nil
        activeMessageId = nil
        remainingChunks.removeAll()
        fetchTask?.cancel()
        fetchTask = nil
        releasePlayer()
        phase = .idle
    }

    /// Invalidates active playback if the bound account's login version changed.
    public func handleAccountChanged(accountId: String, currentLoginVersion: UInt64) {
        if activeAccountId == accountId && activeLoginVersion != currentLoginVersion {
            stop()
        }
    }

    public func toggleSpeak(
        messageId: String,
        text: String,
        accountId: String,
        loginVersion: UInt64,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig,
        gateway: any DashboardGatewayProtocol,
        isLoginStillCurrent: @escaping @MainActor () -> Bool
    ) {
        if activeMessageId == messageId && (isActive(for: messageId)) {
            stop()
            return
        }
        stop()

        let chunks = SpeechChunker.split(text)
        guard !chunks.isEmpty else { return }

        let runToken = UUID()
        activeRunToken = runToken
        activeAccountId = accountId
        activeLoginVersion = loginVersion
        activeMessageId = messageId
        remainingChunks = chunks

        playNextChunk(
            runToken: runToken,
            messageId: messageId,
            accountId: accountId,
            baseURL: baseURL,
            profile: profile,
            proxy: proxy,
            gateway: gateway,
            isLoginStillCurrent: isLoginStillCurrent
        )
    }

    private func playNextChunk(
        runToken: UUID,
        messageId: String,
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig,
        gateway: any DashboardGatewayProtocol,
        isLoginStillCurrent: @escaping @MainActor () -> Bool
    ) {
        guard activeRunToken == runToken, isLoginStillCurrent() else {
            if activeRunToken == runToken { stop() }
            return
        }
        guard !remainingChunks.isEmpty else {
            stop()
            return
        }

        let nextText = remainingChunks.removeFirst()
        phase = .loading(messageId: messageId)

        fetchTask = Task { [weak self] in
            guard let self else { return }
            do {
                let result = try await gateway.speakText(
                    accountId: accountId,
                    baseURL: baseURL,
                    profile: profile,
                    text: nextText,
                    proxy: proxy
                )
                guard self.activeRunToken == runToken, isLoginStillCurrent() else {
                    if self.activeRunToken == runToken { self.stop() }
                    return
                }
                let audioPlayer = try AVAudioPlayer(data: result.data)
                let finishDelegate = AudioFinishBridge { [weak self] success in
                    Task { @MainActor in
                        guard let self, self.activeRunToken == runToken else { return }
                        self.releasePlayer()
                        if success {
                            self.playNextChunk(
                                runToken: runToken,
                                messageId: messageId,
                                accountId: accountId,
                                baseURL: baseURL,
                                profile: profile,
                                proxy: proxy,
                                gateway: gateway,
                                isLoginStillCurrent: isLoginStillCurrent
                            )
                        } else {
                            self.phase = .error(messageId: messageId, message: "音频播放中断")
                        }
                    }
                }
                self.playerBridge = finishDelegate
                audioPlayer.delegate = finishDelegate
                audioPlayer.prepareToPlay()
                self.player = audioPlayer
                if audioPlayer.play() {
                    self.phase = .playing(messageId: messageId)
                } else {
                    self.stop()
                    self.phase = .error(messageId: messageId, message: "暂时无法播放网关返回的音频")
                }
            } catch {
                guard self.activeRunToken == runToken else { return }
                let msg = HermesValidation.redactSecrets(error.localizedDescription)
                self.stop()
                self.phase = .error(messageId: messageId, message: msg)
            }
        }
    }

    private var playerBridge: AudioFinishBridge?

    private func releasePlayer() {
        player?.delegate = nil
        player?.stop()
        player = nil
        playerBridge = nil
    }
}

private final class AudioFinishBridge: NSObject, AVAudioPlayerDelegate {
    private let onComplete: (Bool) -> Void
    init(onComplete: @escaping (Bool) -> Void) { self.onComplete = onComplete }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        onComplete(flag)
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        onComplete(false)
    }
}
