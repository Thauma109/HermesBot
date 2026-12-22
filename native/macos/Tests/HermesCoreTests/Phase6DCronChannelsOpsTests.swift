import Foundation
import XCTest
@testable import HermesCore

final class Phase6DCronChannelsOpsTests: XCTestCase {

    // MARK: - 1. Cron Execution State & Write Receipt Mismatch Guard

    func testCronStateHelperDetectsClaimedExecutionAndRejectsIDMismatch() {
        let claimedRow: [String: Any] = [
            "id": "job-1",
            "running": false,
            "live_execution": ["id": "exec-9", "status": "claimed"]
        ]
        let state = CronStateHelper.executionState(from: claimedRow)
        XCTAssertTrue(state.running, "Claimed live_execution must be reported as running")

        // Mismatched job_id on update must produce error
        let mismatch = CronStateHelper.writeError(
            receipt: ["ok": true, "job": ["id": "job-other"]],
            action: .update,
            expectedJobId: "job-1"
        )
        XCTAssertNotNil(mismatch)

        // Trigger/run receipt may put execution id at top-level `id`, must NOT false-positive
        let runReceipt = CronStateHelper.writeError(
            receipt: ["ok": true, "id": "exec-999"],
            action: .run,
            expectedJobId: "job-1"
        )
        XCTAssertNil(runReceipt)

        // Failed write redacts secret from error message
        let failed = CronStateHelper.writeError(
            receipt: ["ok": false, "detail": "Auth failed for sk-secret-1234"],
            action: .create,
            secrets: ["sk-secret-1234"]
        )
        XCTAssertEqual(failed?.contains("sk-secret-1234"), false)
        XCTAssertEqual(failed?.contains("[REDACTED]"), true)
    }

    // MARK: - 2. MoA Config camelCase <-> snake_case Round-Trip

    func testMoAConfigCodecRoundTripAndSnakeCaseSerialization() {
        let raw: [String: Any] = [
            "default_preset": "balanced",
            "active_preset": "deep",
            "enabled": true,
            "aggregator": ["provider": "anthropic", "model": "claude-sonnet-4-5", "reasoning_effort": "high", "enabled": true],
            "reference_models": [
                ["provider": "openai", "model": "gpt-5", "enabled": true],
                ["provider": "google", "model": "gemini-2.5-pro", "enabled": false]
            ],
            "reference_temperature": 0.6,
            "aggregator_temperature": 0.2,
            "reference_timeout": 45.0,
            "degraded_reference_policy": "loud",
            "fanout": "parallel",
            "presets": [
                "deep": [
                    "enabled": true,
                    "aggregator": ["provider": "anthropic", "model": "claude-opus-4-1", "enabled": true],
                    "reference_models": [["provider": "openai", "model": "o3", "enabled": true]]
                ]
            ]
        ]

        let parsed = MoAConfigCodec.parseConfig(raw)
        XCTAssertEqual(parsed.defaultPreset, "balanced")
        XCTAssertEqual(parsed.activePreset, "deep")
        XCTAssertEqual(parsed.topLevel.enabled, true)
        XCTAssertEqual(parsed.topLevel.aggregator.reasoningEffort, "high")
        XCTAssertEqual(parsed.topLevel.referenceModels.count, 2)
        XCTAssertEqual(parsed.topLevel.referenceModels[1].enabled, false)
        XCTAssertEqual(parsed.topLevel.degradedReferencePolicy, "loud")
        XCTAssertEqual(parsed.presets["deep"]?.aggregator.model, "claude-opus-4-1")

        let serialized = MoAConfigCodec.serializeConfig(parsed)
        XCTAssertEqual(serialized["default_preset"] as? String, "balanced")
        XCTAssertEqual(serialized["active_preset"] as? String, "deep")
        XCTAssertEqual(serialized["degraded_reference_policy"] as? String, "loud")
        let agg = serialized["aggregator"] as? [String: Any]
        XCTAssertEqual(agg?["reasoning_effort"] as? String, "high")
    }

    // MARK: - 3. Backup Filename Sanitization

    func testBackupArchiveFilenameValidatorSanitizesTraversalAndEnforcesZip() {
        XCTAssertEqual(BackupArchiveFilenameValidator.sanitizeBackupFilename("backups/daily 2026.zip"), "daily_2026.zip")
        XCTAssertEqual(BackupArchiveFilenameValidator.sanitizeBackupFilename("../../etc/passwd"), "passwd.zip")
        XCTAssertEqual(BackupArchiveFilenameValidator.sanitizeBackupFilename(".."), "hermes-backup.zip")
        XCTAssertEqual(BackupArchiveFilenameValidator.sanitizeBackupFilename("snapshot"), "snapshot.zip")
    }

    // MARK: - 4. Settings Cache Fencing for Phase 6D Sections

    @MainActor
    func testPhase6DSettingsCacheFencingAcrossCronChannelsWebhooksMoAOps() {
        let cache = GatewaySettingsCache()
        let acc = "acc-6d"
        cache.syncLoginVersion(1, for: acc)

        let job = CronJobItem(id: "j1", name: "Daily Brief", schedule: "0 9 * * *", model: "gpt-5", timezone: "Asia/Shanghai", noAgent: false)
        let rf = cache.beginRead(accountId: acc, section: .cron, loginVersion: 1)
        XCTAssertTrue(cache.commitRead([job], fence: rf))

        let chBefore = [GatewayChannelItem(id: "telegram", name: "Telegram", enabled: false, configured: true, state: "idle", canEdit: true)]
        let chAfter = [GatewayChannelItem(id: "telegram", name: "Telegram", enabled: true, configured: true, state: "idle", canEdit: true)]
        let chReadFence = cache.beginRead(accountId: acc, section: .channels, loginVersion: 1)
        let chWriteFence = cache.beginWrite(accountId: acc, section: .channels, loginVersion: 1, optimisticValue: chAfter)

        // Late read cannot revert optimistic channel toggle
        XCTAssertFalse(cache.commitRead(chBefore, fence: chReadFence))
        let currentCh: (value: [GatewayChannelItem], needsRevalidate: Bool)? = cache.read(accountId: acc, section: .channels, loginVersion: 1)
        XCTAssertEqual(currentCh?.value.first?.enabled, true)
        XCTAssertTrue(cache.completeWrite(chAfter, fence: chWriteFence))

        // Account re-login purges all Phase 6D sections
        cache.invalidateAccount(acc, newLoginVersion: 2)
        let staleCron: (value: [CronJobItem], needsRevalidate: Bool)? = cache.read(accountId: acc, section: .cron, loginVersion: 2)
        let staleCh: (value: [GatewayChannelItem], needsRevalidate: Bool)? = cache.read(accountId: acc, section: .channels, loginVersion: 2)
        XCTAssertNil(staleCron)
        XCTAssertNil(staleCh)
    }
}
