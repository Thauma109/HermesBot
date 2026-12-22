import Foundation
import XCTest
@testable import HermesCore

final class Phase6AModelsAndSettingsCacheTests: XCTestCase {

    // MARK: - Shared Gateway Settings Cache & Concurrency Fencing (docs/architecture.md)

    @MainActor
    func testSettingsCache_SlowReadStartedBeforeWriteCannotOverwriteNewerWrite() {
        let cache = GatewaySettingsCache()
        let accountId = "acc-1"
        let loginVer: UInt64 = 1

        // 1. Seed initial cached state
        let seedFence = cache.beginRead(accountId: accountId, section: .fallbackProviders, loginVersion: loginVer)
        let initial = [FallbackProviderEntry(provider: "openai", model: "gpt-4o")]
        XCTAssertTrue(cache.commitRead(initial, fence: seedFence))

        // 2. Slow background read starts at writeVersion=0
        let slowReadFence = cache.beginRead(accountId: accountId, section: .fallbackProviders, loginVersion: loginVer)

        // 3. User performs optimistic write while slow read is in flight
        let written = [FallbackProviderEntry(provider: "anthropic", model: "claude-sonnet-4-5")]
        let writeFence = cache.beginWrite(accountId: accountId, section: .fallbackProviders, loginVersion: loginVer, optimisticValue: written)
        XCTAssertTrue(cache.completeWrite(written, fence: writeFence))

        // 4. Slow stale read arrives later -> MUST be rejected
        XCTAssertFalse(cache.commitRead(initial, fence: slowReadFence))

        let cached: (value: [FallbackProviderEntry], needsRevalidate: Bool)? = cache.read(
            accountId: accountId, section: .fallbackProviders, loginVersion: loginVer
        )
        XCTAssertEqual(cached?.value, written)
    }

    @MainActor
    func testSettingsCache_FailedWriteRollbackRequiresMatchingLoginAndWriteVersion() {
        let cache = GatewaySettingsCache()
        let accountId = "acc-1"
        let loginVer: UInt64 = 1
        let baseline = [FallbackProviderEntry(provider: "openai", model: "gpt-4o")]
        let writeA = [FallbackProviderEntry(provider: "anthropic", model: "claude-3-7-sonnet")]
        let writeB = [FallbackProviderEntry(provider: "google", model: "gemini-2.5-pro")]

        // Case 1: Write A fails without any newer write -> rolls back to baseline
        let fenceA1 = cache.beginWrite(accountId: accountId, section: .fallbackProviders, loginVersion: loginVer, optimisticValue: writeA)
        XCTAssertTrue(cache.rollbackWrite(to: baseline, fence: fenceA1))
        let afterRollback: (value: [FallbackProviderEntry], needsRevalidate: Bool)? = cache.read(
            accountId: accountId, section: .fallbackProviders, loginVersion: loginVer
        )
        XCTAssertEqual(afterRollback?.value, baseline)

        // Case 2: Write A starts, then Write B supersedes it, then Write A fails -> MUST NOT roll back Write B
        let fenceA2 = cache.beginWrite(accountId: accountId, section: .fallbackProviders, loginVersion: loginVer, optimisticValue: writeA)
        let fenceB = cache.beginWrite(accountId: accountId, section: .fallbackProviders, loginVersion: loginVer, optimisticValue: writeB)
        XCTAssertFalse(cache.rollbackWrite(to: baseline, fence: fenceA2))
        XCTAssertTrue(cache.completeWrite(writeB, fence: fenceB))
        let afterSupersede: (value: [FallbackProviderEntry], needsRevalidate: Bool)? = cache.read(
            accountId: accountId, section: .fallbackProviders, loginVersion: loginVer
        )
        XCTAssertEqual(afterSupersede?.value, writeB)

        // Case 3: Account re-login bumps loginVersion -> old write failure cannot restore old gateway data
        let fenceOldLogin = cache.beginWrite(accountId: accountId, section: .fallbackProviders, loginVersion: loginVer, optimisticValue: writeA)
        cache.invalidateAccount(accountId, newLoginVersion: 2)
        XCTAssertFalse(cache.rollbackWrite(to: baseline, fence: fenceOldLogin))
        let afterRelogin: (value: [FallbackProviderEntry], needsRevalidate: Bool)? = cache.read(
            accountId: accountId, section: .fallbackProviders, loginVersion: 2
        )
        XCTAssertNil(afterRelogin)
    }

    @MainActor
    func testSettingsCache_AuxiliaryModelsAlwaysBypassDisplayCache() {
        let cache = GatewaySettingsCache()
        let fence = cache.beginRead(accountId: "acc-1", section: .auxiliaryModels, loginVersion: 1)
        let items = [AuxiliaryModelEntry(task: "compression", provider: "openai", model: "gpt-4o-mini")]
        XCTAssertTrue(cache.commitRead(items, fence: fence))

        // Must return nil so caller always fetches fresh snapshot before editing auxiliary routes
        let readResult: (value: [AuxiliaryModelEntry], needsRevalidate: Bool)? = cache.read(
            accountId: "acc-1", section: .auxiliaryModels, loginVersion: 1
        )
        XCTAssertNil(readResult)
    }

    // MARK: - Comment-Preserving YAML Model Alias Helper

    func testModelAliasYAMLHelper_PreservesCommentsUnknownKeysAndGuardsApiKeyOnBaseURLChange() throws {
        let initialYaml = """
        # Global Hermes configuration
        model:
          default: claude-sonnet-4-5

        # Custom aliases section
        model_aliases:
          fast:
            # Keep this inline comment
            model: "gpt-4o-mini"
            provider: "openai"
            base_url: "https://api.example.com/v1"
            api_key: "sk-live-secret-123"
            custom_extra_flag: true
        """

        // 1. Update model without changing base_url origin -> keeps api_key, comment, and custom_extra_flag
        let updated = try ModelAliasYAMLHelper.upsertAlias(
            in: initialYaml,
            draft: ModelAliasDraft(
                alias: "fast",
                previousAlias: "fast",
                source: .modelAliases,
                model: "gpt-4.1-mini",
                provider: "openai",
                baseUrl: "https://api.example.com/v2"
            )
        )
        XCTAssertTrue(updated.contains("# Global Hermes configuration"))
        XCTAssertTrue(updated.contains("# Keep this inline comment"))
        XCTAssertTrue(updated.contains("custom_extra_flag: true"))
        XCTAssertTrue(updated.contains("api_key: \"sk-live-secret-123\""))
        XCTAssertTrue(updated.contains("model: \"gpt-4.1-mini\""))

        // 2. Changing base_url origin WITHOUT re-entering api_key or setting clearApiKey MUST throw
        XCTAssertThrowsError(try ModelAliasYAMLHelper.upsertAlias(
            in: initialYaml,
            draft: ModelAliasDraft(
                alias: "fast",
                previousAlias: "fast",
                source: .modelAliases,
                model: "gpt-4.1-mini",
                provider: "openai",
                baseUrl: "https://evil-attacker.test/v1"
            )
        ))

        // 3. Explicit clearApiKey allows origin change and strips the old secret
        let originChanged = try ModelAliasYAMLHelper.upsertAlias(
            in: initialYaml,
            draft: ModelAliasDraft(
                alias: "fast",
                previousAlias: "fast",
                source: .modelAliases,
                model: "gpt-4.1-mini",
                provider: "openai",
                baseUrl: "https://other.example.org/v1",
                clearApiKey: true
            )
        )
        XCTAssertFalse(originChanged.contains("sk-live-secret-123"))
        XCTAssertTrue(originChanged.contains("base_url: \"https://other.example.org/v1\""))

        // 4. Delete alias leaves section valid (`model_aliases: {}`) and keeps outer comments
        let deleted = try ModelAliasYAMLHelper.deleteAlias(from: initialYaml, aliasName: "fast", source: .modelAliases)
        XCTAssertTrue(deleted.removed)
        XCTAssertTrue(deleted.yaml.contains("# Global Hermes configuration"))
        XCTAssertTrue(deleted.yaml.contains("model_aliases: {}"))
    }

    // MARK: - Quota Parser & Model Token Validation

    func testQuotaParserAndModelsValidation() throws {
        let usage: [String: Any] = [
            "windows": [
                ["label": "5h Rolling", "used_percent": 32.5, "resets_at": "2026-12-22T22:00:00Z"],
                ["label": "Weekly", "used_percent": 110.0]
            ]
        ]
        let parsed = HermesQuotaParser.parseCatalogQuota(provider: "anthropic", providerName: "Anthropic", usage: usage)
        XCTAssertEqual(parsed.windows.count, 2)
        XCTAssertEqual(parsed.windows[0].remainingPercent, 67.5, accuracy: 0.01)
        XCTAssertEqual(parsed.windows[0].reset, "2026-12-22T22:00:00Z")
        XCTAssertEqual(parsed.windows[1].remainingPercent, 0.0, accuracy: 0.01)

        let pooled = HermesQuotaParser.parseCatalogQuota(provider: "openai", usage: ["accounts": [["id": "1"]]])
        XCTAssertTrue(pooled.windows.isEmpty)
        XCTAssertFalse(pooled.notes.isEmpty)

        XCTAssertEqual(try ModelsValidation.modelCommandArguments(model: "claude-sonnet-4-5", provider: "anthropic"), "claude-sonnet-4-5 --provider anthropic --session")
        XCTAssertThrowsError(try ModelsValidation.modelCommandArguments(model: "--inject", provider: nil))
        XCTAssertThrowsError(try ModelsValidation.modelCommandArguments(model: "reset", provider: nil))
        XCTAssertTrue(ModelsValidation.isValidEnvKey("OPENAI_API_KEY"))
        XCTAssertFalse(ModelsValidation.isValidEnvKey("bad-key"))
    }
}
