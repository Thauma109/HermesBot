import XCTest
@testable import HermesCore

final class Phase2ChatUXTests: XCTestCase {
    // MARK: - Markdown Tables & LaTeX Blocks

    func testMarkdownParserParsesGFMTableWithAlignmentsAndEscapedPipes() {
        let md = """
        | Model | Latency | Note |
        | :--- | :---: | ---: |
        | Claude | 120ms | A \\| B |
        | GPT | 95ms | Fast |
        """
        let blocks = HermesMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 1)
        if case .table(_, let headers, let alignments, let rows) = blocks[0] {
            XCTAssertEqual(headers, ["Model", "Latency", "Note"])
            XCTAssertEqual(alignments, [.leading, .center, .trailing])
            XCTAssertEqual(rows.count, 2)
            XCTAssertEqual(rows[0], ["Claude", "120ms", "A | B"])
            XCTAssertEqual(rows[1], ["GPT", "95ms", "Fast"])
        } else {
            XCTFail("Expected table block")
        }
    }

    func testMarkdownParserParsesMathBlockClosedAndStreamingUnclosed() {
        let closed = """
        Intro text

        $$
        \\sum_{i=1}^{n} x_i = \\frac{a}{b}
        $$

        Done
        """
        let blocks = HermesMarkdownParser.parse(closed)
        XCTAssertEqual(blocks.count, 3)
        if case .mathBlock(_, let latex) = blocks[1] {
            XCTAssertTrue(latex.contains("\\sum"))
        } else {
            XCTFail("Expected mathBlock")
        }

        let streamingUnclosed = "$$\n\\alpha + \\beta"
        let partialBlocks = HermesMarkdownParser.parse(streamingUnclosed)
        XCTAssertEqual(partialBlocks.count, 1)
        if case .mathBlock(_, let latex) = partialBlocks[0] {
            XCTAssertEqual(latex, "\\alpha + \\beta")
        } else {
            XCTFail("Expected streaming unclosed mathBlock to parse gracefully")
        }
    }

    func testLaTeXFormatterRendersInlineAndDisplayMathWhileSkippingCodeSpans() {
        let display = LaTeXFormatter.renderMath("\\frac{x^2 + \\alpha}{\\sqrt{n}} \\leq \\infty")
        XCTAssertTrue(display.contains("x²"))
        XCTAssertTrue(display.contains("α"))
        XCTAssertTrue(display.contains("√n"))
        XCTAssertTrue(display.contains("≤"))
        XCTAssertTrue(display.contains("∞"))

        let prose = "Value is $\\pi r^2$ and code `$x^2$` stays raw, also \\(\\alpha \\to \\beta\\)."
        let rendered = LaTeXFormatter.renderInlineMathInProse(prose)
        XCTAssertTrue(rendered.contains("π r²"))
        XCTAssertTrue(rendered.contains("`$x^2$`"))
        XCTAssertTrue(rendered.contains("α → β"))
    }

    // MARK: - Timeline Indexer & Formatter

    func testTimelineRailHelperBuildsAnchorsFiltersSteersAndFormatsTime() {
        let now = Date(timeIntervalSince1970: 1_766_400_000)
        let messages = [
            ChatMessage(id: "1", storedRowId: 1, role: .user, text: "First question", createdAt: now),
            ChatMessage(id: "2", storedRowId: 2, role: .assistant, text: "First answer", createdAt: now),
            ChatMessage(id: "3", storedRowId: 3, role: .user, text: "Steer note", createdAt: now, isSteer: true),
            ChatMessage(id: "4", storedRowId: 4, role: .user, text: "Second question\nmultiline", createdAt: now)
        ]
        let anchors = TimelineRailHelper.buildAnchors(from: messages)
        XCTAssertEqual(anchors.map(\.messageId), ["1", "4"])
        XCTAssertEqual(anchors[1].preview, "Second question multiline")

        XCTAssertEqual(TimelineRailHelper.nextIndex(action: "down", current: 0, count: 3), 1)
        XCTAssertEqual(TimelineRailHelper.nextIndex(action: "up", current: 0, count: 3), 0)
        XCTAssertEqual(TimelineRailHelper.nextIndex(action: "end", current: 0, count: 3), 2)
        XCTAssertEqual(TimelineRailHelper.nextIndex(action: "home", current: 2, count: 3), 0)

        let sameDay = TimelineRailHelper.formatCompactTime(now, now: now, chinese: true)
        XCTAssertTrue(sameDay.contains(":"))
        let yesterday = Calendar.current.date(byAdding: .day, value: -1, to: now)!
        XCTAssertTrue(TimelineRailHelper.formatCompactTime(yesterday, now: now, chinese: true).hasPrefix("昨天 "))
    }

    // MARK: - Conversation Exporter (Markdown & Safe Escaped HTML)

    func testConversationExporterEscapesHTMLAgainstXSS() {
        let msgs = [
            ChatMessage(
                id: "1",
                role: .user,
                text: "Test <script>alert('xss')</script>",
                replyQuote: ReplyQuote(messageId: "0", role: .assistant, snippet: "<b>quote</b>")
            ),
            ChatMessage(
                id: "2",
                role: .assistant,
                text: "Safe reply & details",
                attachments: [AttachmentItem(name: "report.pdf")]
            )
        ]
        let md = ConversationExporter.exportMarkdown(title: "Audit", botTitle: "Hermes", messages: msgs)
        XCTAssertTrue(md.contains("# Audit"))
        XCTAssertTrue(md.contains("report.pdf"))

        let html = ConversationExporter.exportHTML(title: "<img onerror=1>", botTitle: "Hermes", messages: msgs)
        XCTAssertFalse(html.contains("<script>"))
        XCTAssertFalse(html.contains("<img onerror=1>"))
        XCTAssertTrue(html.contains("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"))
        XCTAssertTrue(html.contains("Content-Security-Policy"))
    }

    // MARK: - Subagent Frame Parsing & Structured Media Extraction

    func testSubagentEventParsingAndStructuredAttachmentExtraction() throws {
        let subagentFrame: [String: Any] = [
            "jsonrpc": "2.0",
            "method": "event",
            "params": [
                "type": "subagent.progress",
                "session_id": "rt-1",
                "payload": [
                    "subagent_id": "sub-1",
                    "delegation_id": "del-9",
                    "goal": "Audit auth module",
                    "tool_name": "grep",
                    "tool_count": 4,
                    "model": "claude-sonnet"
                ]
            ]
        ]
        let parsed = try XCTUnwrap(DashboardFrameParser.parse(subagentFrame))
        if case .subagentUpdate(let sub) = DashboardFrameParser.toStreamEvent(parsed, runtimeSessionId: "rt-1") {
            XCTAssertEqual(sub.subagentId, "sub-1")
            XCTAssertEqual(sub.goal, "Audit auth module")
            XCTAssertEqual(sub.status, "running")
            XCTAssertEqual(sub.toolCount, 4)
            XCTAssertEqual(sub.lastTool, "grep")
        } else {
            XCTFail("Expected .subagentUpdate")
        }

        let msgRow: [String: Any] = [
            "id": 99,
            "role": "assistant",
            "content": [
                ["type": "text", "text": "Here is the chart"],
                ["type": "image_url", "image_url": ["url": "/api/chat/image?path=charts/plot.png"]]
            ],
            "attachments": [
                ["name": "../../secret.pdf", "path": "/api/files/download?path=secret.pdf", "mime_type": "application/pdf"]
            ]
        ]
        let page = try SessionMessagesPageMapper.mapPage(response: ["messages": [msgRow]], requestedLimit: 10, requestedOffset: 0)
        XCTAssertEqual(page.messages.count, 1)
        XCTAssertEqual(page.messages[0].attachments.count, 2)
        XCTAssertEqual(page.messages[0].attachments[0].name, "secret.pdf") // path traversal sanitized
        XCTAssertTrue(page.messages[0].attachments[1].isImage)
    }

    // MARK: - Authenticated Media Store Isolation & Atomic Write

    func testAuthenticatedMediaStoreIsolatesAccountsAndWritesAtomically() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("hermes-media-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let store = AuthenticatedMediaStore(maxMemoryEntries: 8, diskDirectory: tempDir)
        let bytesA = Data("image-a".utf8)
        let bytesB = Data("image-b".utf8)
        await store.store(data: bytesA, accountId: "acc-A", remotePath: "/api/chat/image?id=1")
        await store.store(data: bytesB, accountId: "acc-B", remotePath: "/api/chat/image?id=1")

        let hitA = await store.cachedData(accountId: "acc-A", remotePath: "/api/chat/image?id=1")
        let hitB = await store.cachedData(accountId: "acc-B", remotePath: "/api/chat/image?id=1")
        XCTAssertEqual(hitA, bytesA)
        XCTAssertEqual(hitB, bytesB)

        await store.clearAccount("acc-A")
        let dest = tempDir.appendingPathComponent("saved.png")
        try AuthenticatedMediaStore.writeAtomically(data: bytesB, to: dest)
        XCTAssertEqual(try Data(contentsOf: dest), bytesB)
    }
}
