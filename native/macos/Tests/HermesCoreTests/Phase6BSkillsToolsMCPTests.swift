import Foundation
import XCTest
@testable import HermesCore

final class Phase6BSkillsToolsMCPTests: XCTestCase {

    // MARK: - 1. Validation Rules

    func testSkillsToolsMCPValidation() throws {
        // Safe segments
        XCTAssertEqual(try SkillsToolsMCPValidation.assertSafeSegment("github-mcp", label: "MCP"), "github-mcp")
        XCTAssertThrowsError(try SkillsToolsMCPValidation.assertSafeSegment("", label: "MCP"))
        XCTAssertThrowsError(try SkillsToolsMCPValidation.assertSafeSegment("../bad", label: "MCP"))
        XCTAssertThrowsError(try SkillsToolsMCPValidation.assertSafeSegment("a/b", label: "MCP"))
        XCTAssertThrowsError(try SkillsToolsMCPValidation.assertSafeSegment("bad\nname", label: "MCP"))

        // Skill names allow category/name but reject control chars
        XCTAssertEqual(try SkillsToolsMCPValidation.assertValidSkillName("ops/deploy"), "ops/deploy")
        XCTAssertThrowsError(try SkillsToolsMCPValidation.assertValidSkillName("bad\nskill"))
        XCTAssertThrowsError(try SkillsToolsMCPValidation.assertValidSkillName("   "))

        // Env keys
        XCTAssertTrue(SkillsToolsMCPValidation.isValidEnvKey("OPENAI_API_KEY_2"))
        XCTAssertFalse(SkillsToolsMCPValidation.isValidEnvKey("lowercase_key"))
        XCTAssertFalse(SkillsToolsMCPValidation.isValidEnvKey("BAD-KEY"))
        XCTAssertFalse(SkillsToolsMCPValidation.isValidEnvKey(""))

        // MCP HTTP endpoints
        XCTAssertEqual(try SkillsToolsMCPValidation.assertValidMCPEndpoint("https://mcp.example.com/sse"), "https://mcp.example.com/sse")
        XCTAssertThrowsError(try SkillsToolsMCPValidation.assertValidMCPEndpoint("file:///etc/passwd"))
        XCTAssertThrowsError(try SkillsToolsMCPValidation.assertValidMCPEndpoint("javascript:alert(1)"))
    }

    // MARK: - 2. ProfileSettingsCodec Parity with Electron hermesProfileSettings.ts

    func testProfileSettingsCodecExtractAndMinimalPatch() throws {
        let gatewayConfig: [String: Any] = [
            "agent": [
                "reasoning_effort": false,
                "max_turns": "unlimited",
                "api_max_retries": 3
            ],
            "terminal": [
                "backend": "local",
                "vercel_runtime": "node24",
                "vercel_image": "should-be-hidden",
                "docker_volumes": ["/a:/b:ro", "/c:/d"]
            ],
            "display": [
                "show_reasoning": false,
                "platforms": ["cli": ["show_reasoning": true]]
            ],
            "delegation": [
                "max_concurrent_children": 4,
                "inherit_mcp_toolsets": true
            ]
        ]

        let extracted = ProfileSettingsCodec.extract(from: gatewayConfig)
        XCTAssertEqual(extracted["agent.reasoning_effort"], .text("none"))
        XCTAssertEqual(extracted["agent.max_turns"], .number(nil))
        XCTAssertEqual(extracted["agent.api_max_retries"], .number(3))
        XCTAssertNil(extracted["terminal.vercel_image"], "vercel_image must be omitted when vercel_runtime is set")
        XCTAssertEqual(extracted["terminal.docker_volumes"], .text("/a:/b:ro\n/c:/d"))
        XCTAssertEqual(extracted["display.show_reasoning"], .bool(true), "CLI show_reasoning takes precedence")
        XCTAssertEqual(extracted["delegation.inherit_mcp_toolsets"], .bool(true))

        // Minimal patch + dual write for display.show_reasoning
        let patch = try ProfileSettingsCodec.makePatch(
            before: extracted,
            changes: [
                "display.show_reasoning": .bool(false),
                "terminal.docker_volumes": .text(" /x:/y:ro \n\n /z:/w ")
            ],
            live: extracted
        )
        let displayPatch = patch["display"] as? [String: Any]
        XCTAssertEqual(displayPatch?["show_reasoning"] as? Bool, false)
        let cliPatch = (displayPatch?["platforms"] as? [String: Any])?["cli"] as? [String: Any]
        XCTAssertEqual(cliPatch?["show_reasoning"] as? Bool, false)

        let termPatch = patch["terminal"] as? [String: Any]
        XCTAssertEqual(termPatch?["docker_volumes"] as? [String], ["/x:/y:ro", "/z:/w"])

        // Conflict detection (409) when live changed since before
        var mutatedLive = extracted
        mutatedLive["agent.api_max_retries"] = .number(5)
        XCTAssertThrowsError(try ProfileSettingsCodec.makePatch(
            before: extracted,
            changes: ["agent.api_max_retries": .number(4)],
            live: mutatedLive
        )) { err in
            XCTAssertEqual((err as? HermesError)?.statusCode, 409)
        }

        // Unexposed field rejection
        XCTAssertThrowsError(try ProfileSettingsCodec.makePatch(
            before: extracted,
            changes: ["browser.engine": .text("auto")],
            live: extracted
        ))
    }

    // MARK: - 3. GatewaySettingsCache Concurrency Guards for Skills / Toolsets / MCP

    @MainActor
    func testSkillsToolsetsMCPSettingsCacheFencing() {
        let cache = GatewaySettingsCache()
        let acc = "acc-6b"
        cache.syncLoginVersion(1, for: acc)

        let initial = [GatewayToolsetItem(name: "terminal", enabled: true)]
        let readFence = cache.beginRead(accountId: acc, section: .toolsets, loginVersion: 1)

        // Local toggle starts while read is in flight
        let toggled = [GatewayToolsetItem(name: "terminal", enabled: false)]
        let writeFence = cache.beginWrite(accountId: acc, section: .toolsets, loginVersion: 1, optimisticValue: toggled)

        // Late read must be dropped and cannot revert optimistic write
        XCTAssertFalse(cache.commitRead(initial, fence: readFence))
        let current: (value: [GatewayToolsetItem], needsRevalidate: Bool)? = cache.read(accountId: acc, section: .toolsets, loginVersion: 1)
        XCTAssertEqual(current?.value.first?.enabled, false)

        // Rollback on failure restores previous value only while fence matches
        XCTAssertTrue(cache.rollbackWrite(to: initial, fence: writeFence))
        let rolledBack: (value: [GatewayToolsetItem], needsRevalidate: Bool)? = cache.read(accountId: acc, section: .toolsets, loginVersion: 1)
        XCTAssertEqual(rolledBack?.value.first?.enabled, true)

        // Login version bump wipes skills/toolsets/mcp caches
        cache.invalidateAccount(acc, newLoginVersion: 2)
        let afterRelogin: (value: [GatewayToolsetItem], needsRevalidate: Bool)? = cache.read(accountId: acc, section: .toolsets, loginVersion: 2)
        XCTAssertNil(afterRelogin)
    }

    // MARK: - 4. Native NWListener MCP OAuth 127.0.0.1 Loopback Server Tests

    func testMCPOAuthLoopbackServerAcceptsCallbackAndEnforcesSecurityHeaders() async throws {
        let coordinator = MCPOAuthLoopbackCoordinator()
        let captured = CallbackCapture()

        let (server, redirectURI) = try await coordinator.beginListener(
            accountId: "acc-oauth",
            serverName: "github",
            expectedLoginVersion: 7,
            ttlSeconds: 30,
            loginVersionProvider: { _ in 7 },
            onCallback: { sid, query in
                await captured.record(sessionId: sid, query: query)
            }
        )

        XCTAssertTrue(redirectURI.hasPrefix("http://127.0.0.1:"))
        XCTAssertTrue(redirectURI.hasSuffix("/callback"))
        await coordinator.activateListener(server, sessionId: "sess-123")
        let countBefore = await coordinator.activeListenerCount()
        XCTAssertEqual(countBefore, 1)

        // 1. Unknown path -> 404 with static CSP
        let baseRoot = redirectURI.replacingOccurrences(of: "/callback", with: "/unknown")
        let (_, notFoundResp) = try await URLSession.shared.data(from: URL(string: baseRoot)!)
        let http404 = try XCTUnwrap(notFoundResp as? HTTPURLResponse)
        XCTAssertEqual(http404.statusCode, 404)
        XCTAssertEqual(http404.value(forHTTPHeaderField: "Content-Security-Policy"), "default-src 'none'; sandbox")
        XCTAssertEqual(http404.value(forHTTPHeaderField: "X-Content-Type-Options"), "nosniff")
        XCTAssertEqual(http404.value(forHTTPHeaderField: "Cache-Control"), "no-store")

        // 2. Valid GET /callback with XSS-probe query params -> 200 static HTML, zero reflection, callback invoked once
        let callbackURL = URL(string: "\(redirectURI)?code=secret_code_42&state=%3Cscript%3Ealert(1)%3C/script%3E&iss=https%3A%2F%2Fauth.example")!
        let (bodyData, okResp) = try await URLSession.shared.data(from: callbackURL)
        let http200 = try XCTUnwrap(okResp as? HTTPURLResponse)
        XCTAssertEqual(http200.statusCode, 200)
        XCTAssertEqual(http200.value(forHTTPHeaderField: "Content-Security-Policy"), "default-src 'none'; sandbox")
        XCTAssertEqual(http200.value(forHTTPHeaderField: "X-Content-Type-Options"), "nosniff")
        XCTAssertEqual(http200.value(forHTTPHeaderField: "Cache-Control"), "no-store")
        let html = String(data: bodyData, encoding: .utf8) ?? ""
        XCTAssertFalse(html.contains("<script>"))
        XCTAssertFalse(html.contains("secret_code_42"))

        let calls = await captured.all()
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(calls.first?.sessionId, "sess-123")
        XCTAssertEqual(calls.first?.query.code, "secret_code_42")
        XCTAssertEqual(calls.first?.query.state, "<script>alert(1)</script>")
        XCTAssertEqual(calls.first?.query.iss, "https://auth.example")

        // Allow async close handler to prune active listener
        try? await Task.sleep(nanoseconds: 100_000_000)
        let countAfter = await coordinator.activeListenerCount()
        XCTAssertEqual(countAfter, 0)
    }

    func testMCPOAuthLoopbackServerRejectsStaleLoginVersionAndCleansUpOnAccountChange() async throws {
        let coordinator = MCPOAuthLoopbackCoordinator()
        let captured = CallbackCapture()
        let versionBox = LoginVersionBox(version: 1)

        let (server, redirectURI) = try await coordinator.beginListener(
            accountId: "acc-stale",
            serverName: "slack",
            expectedLoginVersion: 1,
            ttlSeconds: 30,
            loginVersionProvider: { _ in await versionBox.current() },
            onCallback: { sid, query in
                await captured.record(sessionId: sid, query: query)
            }
        )
        await coordinator.activateListener(server, sessionId: "sess-stale")

        // Simulate re-login bumping loginVersion
        await versionBox.set(2)

        let (_, resp) = try await URLSession.shared.data(from: URL(string: "\(redirectURI)?code=abc")!)
        let http = try XCTUnwrap(resp as? HTTPURLResponse)
        XCTAssertEqual(http.statusCode, 409)
        let calls = await captured.all()
        XCTAssertTrue(calls.isEmpty, "Stale loginVersion must never fire gateway OAuth callback")

        // Test explicit cleanupAccount
        let (server2, _) = try await coordinator.beginListener(
            accountId: "acc-cleanup",
            serverName: "linear",
            expectedLoginVersion: 1,
            ttlSeconds: 30,
            loginVersionProvider: { _ in 1 },
            onCallback: { _, _ in }
        )
        await coordinator.activateListener(server2, sessionId: "sess-2")
        let countActive = await coordinator.activeListenerCount()
        XCTAssertEqual(countActive, 1)
        await coordinator.cleanupAccount("acc-cleanup")
        let countAfterCleanup = await coordinator.activeListenerCount()
        XCTAssertEqual(countAfterCleanup, 0)
    }

    func testMCPOAuthLoopbackServerTTLExpiresDeterministically() async throws {
        let coordinator = MCPOAuthLoopbackCoordinator()
        let (server, _) = try await coordinator.beginListener(
            accountId: "acc-ttl",
            serverName: "notion",
            expectedLoginVersion: 1,
            ttlSeconds: 0.15,
            loginVersionProvider: { _ in 1 },
            onCallback: { _, _ in }
        )
        await coordinator.activateListener(server, sessionId: "sess-ttl")
        let initialCount = await coordinator.activeListenerCount()
        XCTAssertEqual(initialCount, 1)
        try? await Task.sleep(nanoseconds: 350_000_000)
        let closed = await server.isClosed
        XCTAssertTrue(closed)
        let afterCount = await coordinator.activeListenerCount()
        XCTAssertEqual(afterCount, 0)
    }

    // MARK: - 5. Secret Scrubbing & Deprecated Endpoint Guard

    func testSecretScrubbingMasksBearerAndCustomSecrets() {
        let secret = "sk-mcp-super-secret-999"
        let raw = "Upstream rejected Bearer eyJhbGciOiJIUzI1NiJ9.payload with key sk-mcp-super-secret-999"
        let scrubbed = HermesDashboardClient.scrubSecrets(raw, extraSecrets: [secret])
        XCTAssertFalse(scrubbed.contains(secret))
        XCTAssertFalse(scrubbed.contains("eyJhbGciOiJIUzI1NiJ9"))
        XCTAssertTrue(scrubbed.contains("[REDACTED]"))
    }
}

private actor CallbackCapture {
    struct Entry {
        let sessionId: String
        let query: MCPOAuthCallbackQuery
    }
    private var entries: [Entry] = []

    func record(sessionId: String, query: MCPOAuthCallbackQuery) {
        entries.append(Entry(sessionId: sessionId, query: query))
    }

    func all() -> [Entry] {
        entries
    }
}

private actor LoginVersionBox {
    private var value: UInt64
    init(version: UInt64) { self.value = version }
    func current() -> UInt64 { value }
    func set(_ next: UInt64) { value = next }
}
