import XCTest
@testable import HermesCore

final class Phase5VoiceAndSpeechTests: XCTestCase {
    func testPCM16EncodingAndWAVHeaderStructure() {
        let samples: [Float] = [0.0, 0.5, -0.5, 1.5, -2.0, .nan]
        let pcm = PCMAndWAVEncoder.encodeFloat32ToPCM16(samples)
        XCTAssertEqual(pcm.count, samples.count * 2)

        let wav = PCMAndWAVEncoder.encodeWAV(pcm16Data: pcm, sampleRate: 16_000, channels: 1)
        XCTAssertEqual(wav.count, 44 + pcm.count)
        XCTAssertEqual(String(data: wav.subdata(in: 0..<4), encoding: .ascii), "RIFF")
        XCTAssertEqual(String(data: wav.subdata(in: 8..<12), encoding: .ascii), "WAVE")
        XCTAssertEqual(String(data: wav.subdata(in: 12..<16), encoding: .ascii), "fmt ")
        XCTAssertEqual(String(data: wav.subdata(in: 36..<40), encoding: .ascii), "data")

        let dataURL = PCMAndWAVEncoder.wavDataURL(from: pcm)
        XCTAssertTrue(dataURL.hasPrefix("data:audio/wav;base64,"))
        let decoded = PCMAndWAVEncoder.decodeAudioDataURL(dataURL)
        XCTAssertEqual(decoded?.mimeType, "audio/wav")
        XCTAssertEqual(decoded?.data, wav)

        XCTAssertNil(PCMAndWAVEncoder.decodeAudioDataURL("https://evil.example.com/a.mp3"))
        XCTAssertNil(PCMAndWAVEncoder.decodeAudioDataURL("data:text/html;base64,PGI+"))
    }

    func testSpeechChunkerSplitsByNewlineSentenceSpaceAndPreservesEmojis() {
        XCTAssertEqual(SpeechChunker.split("   \n  "), [])

        let paragraphs = "第一段很长的内容用于测试换行优先级\n第二段在这里继续补充说明"
        let pChunks = SpeechChunker.split(paragraphs, limit: 22)
        XCTAssertEqual(pChunks.count, 2)
        XCTAssertEqual(pChunks[0], "第一段很长的内容用于测试换行优先级")

        let sentences = "这是一句完整的中文陈述。第二句紧随其后！第三句收尾？"
        let sChunks = SpeechChunker.split(sentences, limit: 12)
        XCTAssertEqual(sChunks.count, 3)
        XCTAssertEqual(sChunks[0], "这是一句完整的中文陈述。")
        XCTAssertEqual(sChunks[1], "第二句紧随其后！")
        XCTAssertEqual(sChunks[2], "第三句收尾？")

        // Emojis must never be torn apart
        let emojis = String(repeating: "🚀", count: 10)
        let eChunks = SpeechChunker.split(emojis, limit: 4)
        XCTAssertEqual(eChunks, ["🚀🚀🚀🚀", "🚀🚀🚀🚀", "🚀🚀"])
    }

    @MainActor
    func testSpeechControllerReleasesOnAccountLoginVersionChange() {
        let controller = SpeechPlaybackController()
        controller.handleAccountChanged(accountId: "acc-1", currentLoginVersion: 2)
        XCTAssertEqual(controller.phase, .idle)
    }
}
