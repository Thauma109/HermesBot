import XCTest
@testable import HermesCore

final class Phase4IntelligentUITests: XCTestCase {
    // MARK: - Sandbox URL & HTML Fragment Security

    func testSandboxPolicyAllowsOnlyExactHermesIUIFrameURL() {
        XCTAssertTrue(IUISandboxPolicy.isAllowedFrameURL("hermes-iui://sandbox/frame"))
        XCTAssertFalse(IUISandboxPolicy.isAllowedFrameURL("hermes-iui://sandbox/frame?evil=1"))
        XCTAssertFalse(IUISandboxPolicy.isAllowedFrameURL("hermes-iui://sandbox:8080/frame"))
        XCTAssertFalse(IUISandboxPolicy.isAllowedFrameURL("hermes-iui://user:pass@sandbox/frame"))
        XCTAssertFalse(IUISandboxPolicy.isAllowedFrameURL("hermes-iui://other/frame"))
        XCTAssertFalse(IUISandboxPolicy.isAllowedFrameURL("https://evil.example.com/frame"))
        XCTAssertFalse(IUISandboxPolicy.isAllowedFrameURL("file:///etc/passwd"))
        XCTAssertFalse(IUISandboxPolicy.isAllowedFrameURL("javascript:alert(1)"))
    }

    func testSandboxSanitizerStripsExternalScriptsIframesAndEmbeds() {
        let dirty = """
        <style>.box { color: var(--ink); }</style>
        <div class="box">Hello</div>
        <script src="https://evil.example.com/pwn.js"></script>
        <iframe src="https://evil.example.com"></iframe>
        <object data="x"></object>
        <embed src="y" />
        <script>window.hermesUI.resize();</script>
        """
        let clean = IUISandboxPolicy.sanitizeHTMLFragment(dirty)
        XCTAssertTrue(clean.styles.contains(".box"))
        XCTAssertTrue(clean.body.contains("Hello"))
        XCTAssertTrue(clean.body.contains("window.hermesUI.resize()"))
        XCTAssertFalse(clean.body.contains("evil.example.com"))
        XCTAssertFalse(clean.body.contains("<iframe"))
        XCTAssertFalse(clean.body.contains("<object"))
        XCTAssertFalse(clean.body.contains("<embed"))
    }

    // MARK: - Restricted Expression Evaluator Security & Math

    func testExpressionEvaluatorBlocksDangerousIdentifiersAndPrototypeAccess() {
        XCTAssertThrowsError(try IUIExpressionEvaluator.evaluate("window.location", scope: [:]))
        XCTAssertThrowsError(try IUIExpressionEvaluator.evaluate("fetch('https://evil.com')", scope: [:]))
        XCTAssertThrowsError(try IUIExpressionEvaluator.evaluate("eval('1+1')", scope: [:]))
        XCTAssertThrowsError(try IUIExpressionEvaluator.evaluate("obj.__proto__", scope: ["obj": .object([:])]))
        XCTAssertThrowsError(try IUIExpressionEvaluator.evaluate("obj['constructor']", scope: ["obj": .object([:])]))
        XCTAssertThrowsError(try IUIExpressionEvaluator.evaluate("process.env", scope: [:]))
    }

    func testIUIParserAndEvaluatorComputeDerivedValuesAndHandleStateUpdates() throws {
        let source = """
        const [months, setMonths] = useState(6)
        const total = months * 10
        const cheaper = total < 84

        <Card title="Pricing">
          <Slider label="Months" value={months} min={1} max={12} onChange={(v) => setMonths(v)} />
          <Metric label="Total" value={`$${total}`} tone={cheaper ? "positive" : "accent"} />
          <ActionPrompt label="Ask more" prompt="Compare plans" />
        </Card>
        """
        let doc = IUIParser.parse(source)
        XCTAssertTrue(doc.securityViolations.isEmpty)
        XCTAssertEqual(doc.stateDecls.count, 1)
        XCTAssertEqual(doc.derivedDecls.count, 2)
        XCTAssertEqual(doc.nodes.count, 1)

        let scope1 = IUIActionInterpreter.computeScope(document: doc, overrides: [:])
        XCTAssertEqual(scope1["months"], .number(6))
        XCTAssertEqual(scope1["total"], .number(60))
        XCTAssertEqual(scope1["cheaper"], .bool(true))

        // Simulate slider moving to 10
        let action = IUIActionInterpreter.evaluateHandler(
            expression: "(v) => setMonths(v)",
            argValue: .number(10),
            document: doc,
            scope: scope1
        )
        XCTAssertEqual(action, .setState(name: "months", value: .number(10)))

        let scope2 = IUIActionInterpreter.computeScope(document: doc, overrides: ["months": .number(10)])
        XCTAssertEqual(scope2["total"], .number(100))
        XCTAssertEqual(scope2["cheaper"], .bool(false))

        let promptAction = IUIActionInterpreter.evaluateHandler(
            expression: "() => sendPrompt(`Explain ${months} months`)",
            document: doc,
            scope: scope2
        )
        XCTAssertEqual(promptAction, .sendPrompt("Explain 10 months"))
    }

    // MARK: - Streaming Unclosed IUI Block Anti-Flicker & Skill Version

    func testUnclosedStreamingIUIBlockMarkedNotClosedToPreventFlicker() {
        let partial = """
        Here is a chart:

        ```iui
        const [x, setX] = useState(1)
        <Card title="Draft"
        """
        let blocks = HermesMarkdownParser.parse(partial)
        XCTAssertEqual(blocks.count, 2)
        if case .codeBlock(_, let lang, _, let isClosed) = blocks[1] {
            XCTAssertEqual(lang, "iui")
            XCTAssertFalse(isClosed)
        } else {
            XCTFail("Expected unclosed iui codeBlock")
        }

        let closed = partial + ">\n</Card>\n```"
        let closedBlocks = HermesMarkdownParser.parse(closed)
        if case .codeBlock(_, _, _, let isClosed) = closedBlocks[1] {
            XCTAssertTrue(isClosed)
        } else {
            XCTFail("Expected closed iui codeBlock")
        }
    }

    func testIntelligentUISkillVersionExtraction() {
        XCTAssertEqual(IntelligentUISkill.extractVersion(from: IntelligentUISkill.content), IntelligentUISkill.version)
        XCTAssertNil(IntelligentUISkill.extractVersion(from: "no frontmatter"))
    }
}
