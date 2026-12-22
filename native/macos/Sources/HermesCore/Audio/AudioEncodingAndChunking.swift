import Foundation

// MARK: - 16kHz Int16 PCM & Standard RIFF/WAVE Encoder

public enum PCMAndWAVEncoder {
    public static let defaultSampleRate: UInt32 = 16_000
    public static let defaultChannels: UInt16 = 1
    public static let bitsPerSample: UInt16 = 16

    /// Converts normalized Float32 audio samples (`-1.0 ... 1.0`) into little-endian Int16 PCM bytes.
    public static func encodeFloat32ToPCM16(_ samples: [Float]) -> Data {
        var data = Data(capacity: samples.count * 2)
        for sample in samples {
            let clamped = max(-1.0, min(1.0, sample.isFinite ? sample : 0))
            let scaled = clamped >= 1.0 ? Int16.max : Int16((clamped * Float(Int16.max)).rounded())
            var le = scaled.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        return data
    }

    /// Wraps raw little-endian Int16 PCM payload with a standard 44-byte RIFF/WAVE header.
    public static func encodeWAV(
        pcm16Data: Data,
        sampleRate: UInt32 = defaultSampleRate,
        channels: UInt16 = defaultChannels
    ) -> Data {
        let byteRate = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)
        let dataSize = UInt32(min(pcm16Data.count, Int(UInt32.max - 36)))
        let riffSize = 36 &+ dataSize

        var wav = Data(capacity: 44 + Int(dataSize))
        wav.append(contentsOf: "RIFF".utf8)
        appendLE(&wav, riffSize)
        wav.append(contentsOf: "WAVE".utf8)
        wav.append(contentsOf: "fmt ".utf8)
        appendLE(&wav, UInt32(16))       // PCM subchunk size
        appendLE(&wav, UInt16(1))        // AudioFormat = 1 (PCM)
        appendLE(&wav, channels)
        appendLE(&wav, sampleRate)
        appendLE(&wav, byteRate)
        appendLE(&wav, blockAlign)
        appendLE(&wav, bitsPerSample)
        wav.append(contentsOf: "data".utf8)
        appendLE(&wav, dataSize)
        wav.append(pcm16Data.prefix(Int(dataSize)))
        return wav
    }

    public static func wavDataURL(from pcm16Data: Data, sampleRate: UInt32 = defaultSampleRate) -> String {
        let wav = encodeWAV(pcm16Data: pcm16Data, sampleRate: sampleRate)
        return "data:audio/wav;base64,\(wav.base64EncodedString())"
    }

    /// Parses a `data:audio/<subtype>;base64,<payload>` URL returned by `/api/audio/speak`.
    public static func decodeAudioDataURL(_ raw: String) -> (mimeType: String, data: Data)? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("data:audio/"),
              let commaIdx = trimmed.firstIndex(of: ",") else {
            return nil
        }
        let header = String(trimmed[..<commaIdx])
        guard header.lowercased().contains(";base64") else { return nil }
        let mime = header
            .replacingOccurrences(of: "data:", with: "", options: [.caseInsensitive, .anchored])
            .components(separatedBy: ";")
            .first?
            .trimmingCharacters(in: .whitespaces) ?? "audio/mpeg"
        let b64 = String(trimmed[trimmed.index(after: commaIdx)...])
            .replacingOccurrences(of: "\\s+", with: "", options: .regularExpression)
        guard let bytes = Data(base64Encoded: b64), !bytes.isEmpty else { return nil }
        return (mime, bytes)
    }

    private static func appendLE<T: FixedWidthInteger>(_ data: inout Data, _ value: T) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}

// MARK: - Speech Text Chunker (mirrors `speechChunks` in useHermesSpeech.ts)

public enum SpeechChunker {
    public static let defaultLimit = 4000

    private static let sentenceMarks: Set<Character> = ["。", "！", "？", "；", ".", "!", "?"]

    /// Splits long assistant replies into natural sentence/paragraph chunks up to `limit` characters
    /// without breaking Swift grapheme clusters (emojis / combining marks).
    public static func split(_ text: String, limit: Int = defaultLimit) -> [String] {
        let safeLimit = max(1, limit)
        var rest = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rest.isEmpty else { return [] }

        var chunks: [String] = []
        let halfLimit = safeLimit / 2

        while rest.count > safeLimit {
            let chars = Array(rest)
            let windowEnd = min(safeLimit, chars.count)

            var newlineIdx: Int?
            var sentenceIdx: Int?
            var spaceIdx: Int?

            for idx in stride(from: windowEnd - 1, through: 0, by: -1) {
                let ch = chars[idx]
                if newlineIdx == nil && ch == "\n" {
                    newlineIdx = idx
                }
                if sentenceIdx == nil && sentenceMarks.contains(ch) {
                    sentenceIdx = idx + 1
                }
                if spaceIdx == nil && ch == " " {
                    spaceIdx = idx
                }
                if newlineIdx != nil && sentenceIdx != nil && spaceIdx != nil {
                    break
                }
            }

            let cut: Int
            if let nl = newlineIdx, nl >= halfLimit {
                cut = nl
            } else if let sent = sentenceIdx, sent >= halfLimit {
                cut = sent
            } else if let sp = spaceIdx, sp >= halfLimit {
                cut = sp
            } else {
                cut = windowEnd
            }

            let piece = String(chars[..<cut]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !piece.isEmpty {
                chunks.append(piece)
            }
            rest = String(chars[cut...]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if !rest.isEmpty {
            chunks.append(rest)
        }
        return chunks
    }
}
