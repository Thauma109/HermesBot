import Foundation
import XCTest
@testable import HermesCore

final class Phase6CMemoryApprovalsWorkspaceTests: XCTestCase {

    // MARK: - 1. Strict Workspace Path Traversal & Encoding Guard

    func testWorkspacePathGuardRejectsTraversalEncodedSchemesAndControlChars() throws {
        // Valid paths
        XCTAssertEqual(try WorkspacePathGuard.normalizeWorkspacePath("src/app/main.swift"), "src/app/main.swift")
        XCTAssertEqual(try WorkspacePathGuard.normalizeWorkspacePath("/workspace/readme.md"), "/workspace/readme.md")
        XCTAssertEqual(try WorkspacePathGuard.normalizeWorkspacePath("", allowEmpty: true), "")
        XCTAssertEqual(try WorkspacePathGuard.normalizeWorkspacePath("/workspace/dir/", allowEmpty: true), "/workspace/dir")

        // Rejected paths: traversal, encoded segments, double-encoding, schemes, backslashes, trailing slash for files
        let badPaths = [
            "../secret.txt",
            "a/../../etc/passwd",
            "./local.txt",
            "a/./b",
            "%2e%2e/secret",
            "%252e%252e/secret",
            "foo%2fbar",
            "foo%5cbar",
            "foo%00bar",
            "C:\\Windows\\System32",
            "file:///etc/passwd",
            "https://evil.example/file",
            "//network/share",
            "/dir/",
            "/",
            "bad\npath",
            "a//b"
        ]
        for bad in badPaths {
            XCTAssertThrowsError(try WorkspacePathGuard.normalizeWorkspacePath(bad), "Expected rejection for: \(bad)")
        }

        // Rename basename validation
        XCTAssertEqual(try WorkspacePathGuard.validateRenameBasename("notes-v2.md"), "notes-v2.md")
        XCTAssertThrowsError(try WorkspacePathGuard.validateRenameBasename(".."))
        XCTAssertThrowsError(try WorkspacePathGuard.validateRenameBasename("a/b.txt"))
        XCTAssertThrowsError(try WorkspacePathGuard.validateRenameBasename("a\\b.txt"))
        XCTAssertThrowsError(try WorkspacePathGuard.validateRenameBasename(""))
    }

    // MARK: - 2. Memory Provider Field Conditional `when` Visibility

    func testMemoryProviderFieldConditionalWhenVisibility() {
        let field = MemoryProviderField(
            key: "remote_api_key",
            label: "API Key",
            kind: .secret,
            when: [
                "mode": .string("cloud"),
                "enabled": .bool(true),
                "tier": .number(2)
            ]
        )

        XCTAssertTrue(field.isVisible(given: ["mode": "cloud", "enabled": "true", "tier": "2"]))
        XCTAssertTrue(field.isVisible(given: ["mode": "cloud", "enabled": "1", "tier": "2.0"]))
        XCTAssertFalse(field.isVisible(given: ["mode": "local", "enabled": "true", "tier": "2"]))
        XCTAssertFalse(field.isVisible(given: ["mode": "cloud", "enabled": "false", "tier": "2"]))
        XCTAssertFalse(field.isVisible(given: ["mode": "cloud", "enabled": "true", "tier": "1"]))

        let alwaysVisible = MemoryProviderField(key: "host", label: "Host", kind: .text)
        XCTAssertTrue(alwaysVisible.isVisible(given: [:]))
    }

    // MARK: - 3. Atomic Binary Download Writer

    func testWorkspaceFileAtomicWriterCreatesAndReplacesWithoutTempLeftovers() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("hermes-atomic-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let target = dir.appendingPathComponent("export.bin")
        try WorkspaceFileAtomicWriter.writeAtomically(data: Data("version-1".utf8), to: target)
        XCTAssertEqual(try Data(contentsOf: target), Data("version-1".utf8))

        // Overwrite atomically
        try WorkspaceFileAtomicWriter.writeAtomically(data: Data("version-2-updated".utf8), to: target)
        XCTAssertEqual(try Data(contentsOf: target), Data("version-2-updated".utf8))

        // Ensure zero `.hermes-*.part` temp files remain
        let entries = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        XCTAssertEqual(entries, ["export.bin"])
    }

    // MARK: - 4. Security ProfileSettings & Approvals SettingsCache Fencing

    @MainActor
    func testApprovalsAndMemoryCacheFencing() throws {
        let cache = GatewaySettingsCache()
        let acc = "acc-6c"
        cache.syncLoginVersion(1, for: acc)

        let cp = CheckpointsOverview(sessions: [CheckpointSessionItem(session: "s1", files: 3, bytes: 2048)], totalBytes: 2048)
        let fence = cache.beginRead(accountId: acc, section: .approvals, loginVersion: 1)
        XCTAssertTrue(cache.commitRead(cp, fence: fence))

        let hit: (value: CheckpointsOverview, needsRevalidate: Bool)? = cache.read(accountId: acc, section: .approvals, loginVersion: 1)
        XCTAssertEqual(hit?.value.totalBytes, 2048)

        // Security section ProfileSettingsCodec verification (allowlist + redact_secrets + allow_private_urls)
        let liveCfg: [String: Any] = [
            "approvals": ["mode": "smart", "timeout": 60, "mcp_reload_confirm": true],
            "command_allowlist": ["git status", "npm test"],
            "security": ["redact_secrets": true, "allow_private_urls": false],
            "checkpoints": ["enabled": true, "max_snapshots": 10, "max_total_size_mb": 200, "retention_days": 14]
        ]
        let extracted = ProfileSettingsCodec.extract(from: liveCfg)
        XCTAssertEqual(extracted["approvals.mode"], .text("smart"))
        XCTAssertEqual(extracted["command_allowlist"], .text("git status\nnpm test"))
        XCTAssertEqual(extracted["security.redact_secrets"], .bool(true))
        XCTAssertEqual(extracted["security.allow_private_urls"], .bool(false))

        let patch = try ProfileSettingsCodec.makePatch(
            before: extracted,
            changes: [
                "approvals.mode": .text("manual"),
                "command_allowlist": .text("git status\ndocker restart *")
            ],
            live: extracted
        )
        XCTAssertEqual((patch["approvals"] as? [String: Any])?["mode"] as? String, "manual")
        XCTAssertEqual(patch["command_allowlist"] as? [String], ["git status", "docker restart *"])

        // Login change purges .memory / .approvals / .workspace
        cache.invalidateAccount(acc, newLoginVersion: 2)
        let afterBump: (value: CheckpointsOverview, needsRevalidate: Bool)? = cache.read(accountId: acc, section: .approvals, loginVersion: 2)
        XCTAssertNil(afterBump)
    }
}
