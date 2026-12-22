import XCTest
@testable import HermesCore

final class HermesCoreTests: XCTestCase {
    // MARK: - URL & Filename Validation

    func testNormalizeDashboardURL() throws {
        XCTAssertEqual(
            try HermesValidation.normalizeDashboardURL("https://hermes.example.com/"),
            "https://hermes.example.com"
        )
        XCTAssertEqual(
            try HermesValidation.normalizeDashboardURL("hermes.example.com/sub/"),
            "https://hermes.example.com/sub"
        )
        XCTAssertEqual(
            try HermesValidation.normalizeDashboardURL("http://127.0.0.1:8080/"),
            "http://127.0.0.1:8080"
        )
        XCTAssertThrowsError(try HermesValidation.normalizeDashboardURL("http://remote.example.com"))
        XCTAssertThrowsError(try HermesValidation.normalizeDashboardURL("https://user:pass@hermes.example.com"))
        XCTAssertThrowsError(try HermesValidation.normalizeDashboardURL("https://hermes.example.com?foo=bar"))
    }

    func testNormalizeAPIBaseURL() throws {
        XCTAssertEqual(
            try HermesValidation.normalizeAPIBaseURL("http://127.0.0.1:8642/v1"),
            "http://127.0.0.1:8642"
        )
        XCTAssertEqual(
            try HermesValidation.normalizeAPIBaseURL("https://api.example.com/hermes/v1/"),
            "https://api.example.com/hermes"
        )
        XCTAssertThrowsError(try HermesValidation.normalizeAPIBaseURL("http://api.example.com"))
    }

    func testSanitizeDownloadFilename() {
        XCTAssertEqual(HermesValidation.sanitizeDownloadFilename("../../etc/passwd"), "passwd")
        XCTAssertEqual(HermesValidation.sanitizeDownloadFilename("report\u{202E}exe.pdf"), "reportexe.pdf")
        XCTAssertEqual(HermesValidation.sanitizeDownloadFilename("..."), "attachment")
        XCTAssertEqual(HermesValidation.sanitizeDownloadFilename(nil), "attachment")
    }

    func testParseLocalHermesEnv() {
        let env = """
        # Hermes local settings
        export API_SERVER_HOST=0.0.0.0
        API_SERVER_PORT=9001 # custom port
        API_SERVER_KEY="sk-hermes-test-1234"
        """
        let parsed = HermesValidation.parseLocalHermesEnv(content: env)
        XCTAssertEqual(parsed.host, "127.0.0.1")
        XCTAssertEqual(parsed.port, 9001)
        XCTAssertEqual(parsed.baseURL, "http://127.0.0.1:9001")
        XCTAssertTrue(parsed.hasAPIKey)
        XCTAssertEqual(parsed.apiKey, "sk-hermes-test-1234")
    }

    func testRedactSecrets() {
        let raw = "Authorization: Bearer sk-secret-abcdef12345 failed for tok_99999"
        let redacted = HermesValidation.redactSecrets(raw, secrets: ["tok_99999"])
        XCTAssertFalse(redacted.contains("sk-secret-abcdef12345"))
        XCTAssertFalse(redacted.contains("tok_99999"))
        XCTAssertTrue(redacted.contains("[REDACTED]"))
    }

    // MARK: - SSE Parser

    func testSSEParserMultiLineAndDone() {
        var parser = SSEParser()
        XCTAssertNil(parser.feedLine(": keepalive"))
        XCTAssertNil(parser.feedLine("event: message.delta"))
        XCTAssertNil(parser.feedLine("data: {\"delta\":\"hello\"}"))
        let frame1 = parser.feedLine("")
        XCTAssertEqual(frame1, SSEFrame(event: "message.delta", data: "{\"delta\":\"hello\"}"))

        XCTAssertNil(parser.feedLine("data: [DONE]"))
        let frame2 = parser.flush()
        XCTAssertEqual(frame2, SSEFrame(event: "message", data: "[DONE]"))
    }

    // MARK: - Streaming Reveal Engine

    func testStreamingRevealAdaptiveStepAndWordAlignment() {
        let next = StreamingRevealEngine.stepSmoothStreamLength(displayed: 0, target: 40, dtMs: 16.6, finalizing: false)
        XCTAssertGreaterThan(next, 0)
        XCTAssertLessThan(next, 40)

        let aligned = StreamingRevealEngine.alignStreamBoundary(text: "Hello world!", current: 0, candidate: 3)
        // "Hello" has 2 remaining ASCII chars (< 5), so it snaps cleanly to end of "Hello"
        XCTAssertEqual(aligned, 5)

        let settled = StreamingRevealEngine.stepRevealViewport(
            currentHeight: 120,
            currentFeather: 0.2,
            targetHeight: 120,
            dtMs: 16.6,
            active: false
        )
        XCTAssertTrue(settled.settled)
        XCTAssertEqual(settled.featherPx, 0)
    }

    // MARK: - Markdown AST Parser

    func testMarkdownParserBlocksAndUnclosedFence() {
        let sample = """
        # Title

        Hello **Hermes**

        - item one
        - item two

        ```swift
        let x = 42
        """
        let blocks = HermesMarkdownParser.parse(sample)
        XCTAssertEqual(blocks.count, 4)
        if case .heading(_, let level, let text) = blocks[0] {
            XCTAssertEqual(level, 1)
            XCTAssertEqual(text, "Title")
        } else {
            XCTFail("Expected heading block")
        }
        if case .codeBlock(_, let lang, let code, _) = blocks[3] {
            XCTAssertEqual(lang, "swift")
            XCTAssertEqual(code, "let x = 42")
        } else {
            XCTFail("Expected unclosed code block to parse gracefully during streaming")
        }
    }

    // MARK: - WorkspaceStore Concurrency & Fencing

    @MainActor
    func testLoginVersionFencingAndSessionCreationLock() async {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("hermes-test-\(UUID().uuidString)")
        let store = WorkspaceStore(persistence: WorkspacePersistence(directoryURL: tempDir))

        let v1 = store.bumpLoginVersion(for: "acc-1")
        let v2 = store.bumpLoginVersion(for: "acc-1")
        XCTAssertEqual(v1, 1)
        XCTAssertEqual(v2, 2)
        XCTAssertEqual(store.currentLoginVersion(for: "acc-1"), 2)

        let bot = BotProfile(id: "bot-1", accountId: "acc-1", title: "Hermes")
        store.bots = [bot]
        store.createNewSession(for: "bot-1")
        XCTAssertEqual(store.currentSessions(for: bot).count, 1)
        XCTAssertTrue(store.bots[0].activeSessionId?.hasPrefix("draft-") == true)

        try? FileManager.default.removeItem(at: tempDir)
    }

    // MARK: - Transport Proxy & PKCE Cookie Parsing

    func testSessionFactoryCustomProxyValidation() throws {
        let validHTTP = try HermesSessionFactory.makeSession(
            proxy: ProxyConfig(mode: .custom, url: "http://127.0.0.1:7890")
        )
        validHTTP.invalidateAndCancel()

        let validSOCKS = try HermesSessionFactory.makeSession(
            proxy: ProxyConfig(mode: .custom, url: "socks5://user:pass@127.0.0.1:7891")
        )
        validSOCKS.invalidateAndCancel()

        XCTAssertThrowsError(try HermesSessionFactory.makeSession(
            proxy: ProxyConfig(mode: .custom, url: "")
        ))
        XCTAssertThrowsError(try HermesSessionFactory.makeSession(
            proxy: ProxyConfig(mode: .custom, url: "ftp://127.0.0.1:21")
        ))
    }

    func testExtractPKCECookieWithExpiresCommaAndMultipleCookies() throws {
        let url = try XCTUnwrap(URL(string: "https://hermes.example.com/auth/native/authorize"))
        let response = try XCTUnwrap(HTTPURLResponse(
            url: url,
            statusCode: 302,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Set-Cookie": "other=abc; Expires=Tue, 22 Dec 2026 12:00:00 GMT; Path=/, hermes_session_pkce=pkce_tok_123; Expires=Tue, 22 Dec 2026 12:05:00 GMT; HttpOnly; SameSite=Lax; Path=/"
            ]
        ))
        XCTAssertEqual(
            HermesDashboardClient.extractPKCECookie(from: response, url: url),
            "hermes_session_pkce=pkce_tok_123"
        )
    }
}
