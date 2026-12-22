import Foundation
import Observation

/// Logical sections stored inside the shared gateway settings cache.
/// Mirrors Electron `gatewaySettingsCache.ts`, `useGatewayData.ts`, and `docs/architecture.md`.
public enum GatewaySettingsSection: String, CaseIterable, Hashable, Sendable {
    case models
    case auxiliaryModels
    case fallbackProviders
    case modelAliases
    case providerEnv
    case credentialPools
    case customEndpoints
    case providerOAuth
    case quotaOverview
    case skills
    case toolsets
    case mcpServers
    case memory
    case approvals
    case workspace
    case cron
    case channels
    case webhooks
    case moa
    case operations

    /// Auxiliary models must never serve stale display cache before a fresh fetch
    /// (matches Electron `useGatewayData.ts` rule preventing effort-only writes from submitting a stale route).
    public var bypassesDisplayCache: Bool {
        self == .auxiliaryModels
    }
}

/// Token captured when initiating an optimistic or server-backed settings write.
/// Rollback on failure is ONLY allowed when both `loginVersion` and `writeVersion` still match.
public struct GatewayWriteFence: Equatable, Sendable {
    public let accountId: String
    public let section: GatewaySettingsSection
    public let loginVersion: UInt64
    public let writeVersion: UInt64

    public init(
        accountId: String,
        section: GatewaySettingsSection,
        loginVersion: UInt64,
        writeVersion: UInt64
    ) {
        self.accountId = accountId
        self.section = section
        self.loginVersion = loginVersion
        self.writeVersion = writeVersion
    }
}

/// Token captured when initiating a read request.
/// A read arriving after a login change or a newer write is strictly dropped.
public struct GatewayReadFence: Equatable, Sendable {
    public let accountId: String
    public let section: GatewaySettingsSection
    public let loginVersion: UInt64
    public let writeVersion: UInt64

    public init(
        accountId: String,
        section: GatewaySettingsSection,
        loginVersion: UInt64,
        writeVersion: UInt64
    ) {
        self.accountId = accountId
        self.section = section
        self.loginVersion = loginVersion
        self.writeVersion = writeVersion
    }
}

/// Shared, login-versioned & write-versioned gateway settings cache.
///
/// Guarantees (matching `docs/architecture.md` and Electron `gatewaySettingsCache.ts` + `useGatewayData.ts`):
/// 1. Every entry is scoped by `(accountId, section)` and stamped with `loginVersion`.
/// 2. Re-login / switching an account to another gateway bumps `loginVersion` and purges all old entries immediately.
/// 3. Local writes bump `writeVersion`; any slower in-flight read started before that write is rejected when it arrives.
/// 4. On write failure, rollback only applies if `(loginVersion, writeVersion)` still matches the failing write;
///    a newer write or account switch is never clobbered by an older failed write.
@MainActor
@Observable
public final class GatewaySettingsCache {
    public nonisolated static let defaultTTL: TimeInterval = 30.0
    public nonisolated static let defaultRevalidateAfter: TimeInterval = 10.0
    public nonisolated static let maxEntries: Int = 64

    public struct Key: Hashable, Sendable {
        public let accountId: String
        public let section: GatewaySettingsSection

        public init(accountId: String, section: GatewaySettingsSection) {
            self.accountId = accountId
            self.section = section
        }
    }

    private struct CacheEntry {
        let value: Any
        let savedAt: Date
        let loginVersion: UInt64
    }

    private var entries: [Key: CacheEntry] = [:]
    private var insertionOrder: [Key] = []
    private var writeVersions: [Key: UInt64] = [:]
    private var inFlightWriteCounts: [Key: Int] = [:]
    private var accountLoginVersions: [String: UInt64] = [:]

    /// Monotonic revision bumped on state change so SwiftUI observers can react if needed.
    public private(set) var changeCounter: UInt64 = 0

    private let ttl: TimeInterval
    private let revalidateAfter: TimeInterval
    private let maxEntries: Int
    private let clock: @Sendable () -> Date

    public init(
        ttl: TimeInterval = GatewaySettingsCache.defaultTTL,
        revalidateAfter: TimeInterval = GatewaySettingsCache.defaultRevalidateAfter,
        maxEntries: Int = GatewaySettingsCache.maxEntries,
        clock: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.ttl = ttl
        self.revalidateAfter = revalidateAfter
        self.maxEntries = max(1, maxEntries)
        self.clock = clock
    }

    public func currentLoginVersion(for accountId: String) -> UInt64 {
        accountLoginVersions[accountId] ?? 0
    }

    public func syncLoginVersion(_ version: UInt64, for accountId: String) {
        let existing = accountLoginVersions[accountId] ?? 0
        if existing != version {
            invalidateAccount(accountId, newLoginVersion: version)
        }
    }

    public func invalidateAccount(_ accountId: String, newLoginVersion: UInt64? = nil) {
        if let newLoginVersion {
            accountLoginVersions[accountId] = newLoginVersion
        } else {
            accountLoginVersions[accountId] = (accountLoginVersions[accountId] ?? 0) &+ 1
        }
        entries = entries.filter { $0.key.accountId != accountId }
        insertionOrder.removeAll { $0.accountId == accountId }
        writeVersions = writeVersions.filter { $0.key.accountId != accountId }
        inFlightWriteCounts = inFlightWriteCounts.filter { $0.key.accountId != accountId }
        changeCounter &+= 1
    }

    public func invalidate(accountId: String, section: GatewaySettingsSection) {
        let key = Key(accountId: accountId, section: section)
        entries.removeValue(forKey: key)
        insertionOrder.removeAll { $0 == key }
        changeCounter &+= 1
    }

    public func currentWriteVersion(accountId: String, section: GatewaySettingsSection) -> UInt64 {
        writeVersions[Key(accountId: accountId, section: section)] ?? 0
    }

    public func read<T>(
        accountId: String,
        section: GatewaySettingsSection,
        loginVersion: UInt64
    ) -> (value: T, needsRevalidate: Bool)? {
        syncLoginVersion(loginVersion, for: accountId)
        if section.bypassesDisplayCache {
            return nil
        }
        let key = Key(accountId: accountId, section: section)
        guard let entry = entries[key] else { return nil }
        if entry.loginVersion != loginVersion {
            entries.removeValue(forKey: key)
            insertionOrder.removeAll { $0 == key }
            return nil
        }
        let age = max(0, clock().timeIntervalSince(entry.savedAt))
        if age > ttl {
            entries.removeValue(forKey: key)
            insertionOrder.removeAll { $0 == key }
            return nil
        }
        guard let typed = entry.value as? T else { return nil }
        return (typed, age >= revalidateAfter)
    }

    /// Captures a read fence before starting a remote fetch.
    public func beginRead(
        accountId: String,
        section: GatewaySettingsSection,
        loginVersion: UInt64
    ) -> GatewayReadFence {
        syncLoginVersion(loginVersion, for: accountId)
        let key = Key(accountId: accountId, section: section)
        return GatewayReadFence(
            accountId: accountId,
            section: section,
            loginVersion: loginVersion,
            writeVersion: writeVersions[key] ?? 0
        )
    }

    /// Commits a fetched server payload only if loginVersion, writeVersion, and absence of in-flight writes all hold.
    /// Does NOT bump `writeVersion` (matching Electron: server reads must not invalidate concurrent sibling reads).
    @discardableResult
    public func commitRead<T>(
        _ value: T,
        fence: GatewayReadFence
    ) -> Bool {
        let key = Key(accountId: fence.accountId, section: fence.section)
        guard currentLoginVersion(for: fence.accountId) == fence.loginVersion else {
            return false
        }
        guard (writeVersions[key] ?? 0) == fence.writeVersion else {
            return false
        }
        guard (inFlightWriteCounts[key] ?? 0) == 0 else {
            return false
        }
        if !fence.section.bypassesDisplayCache {
            storeEntry(value, for: key, loginVersion: fence.loginVersion)
        }
        changeCounter &+= 1
        return true
    }

    /// Begins a local mutation write: bumps `writeVersion`, increments in-flight write count,
    /// and optionally writes an optimistic value into the shared cache.
    public func beginWrite<T>(
        accountId: String,
        section: GatewaySettingsSection,
        loginVersion: UInt64,
        optimisticValue: T? = nil
    ) -> GatewayWriteFence {
        syncLoginVersion(loginVersion, for: accountId)
        let key = Key(accountId: accountId, section: section)
        let nextWriteVersion = (writeVersions[key] ?? 0) &+ 1
        writeVersions[key] = nextWriteVersion
        inFlightWriteCounts[key] = (inFlightWriteCounts[key] ?? 0) + 1
        if let optimisticValue, !section.bypassesDisplayCache {
            storeEntry(optimisticValue, for: key, loginVersion: loginVersion)
        }
        changeCounter &+= 1
        return GatewayWriteFence(
            accountId: accountId,
            section: section,
            loginVersion: loginVersion,
            writeVersion: nextWriteVersion
        )
    }

    /// Marks an in-flight write as succeeded and updates the cache only if the fence is still current.
    @discardableResult
    public func completeWrite<T>(
        _ confirmedValue: T? = nil,
        fence: GatewayWriteFence
    ) -> Bool {
        let key = Key(accountId: fence.accountId, section: fence.section)
        if let currentCount = inFlightWriteCounts[key], currentCount > 0 {
            inFlightWriteCounts[key] = currentCount - 1
            if inFlightWriteCounts[key] == 0 {
                inFlightWriteCounts.removeValue(forKey: key)
            }
        }
        guard isWriteCurrent(fence) else {
            return false
        }
        if let confirmedValue, !fence.section.bypassesDisplayCache {
            storeEntry(confirmedValue, for: key, loginVersion: fence.loginVersion)
        }
        changeCounter &+= 1
        return true
    }

    /// Rolls back a failed write ONLY if both `loginVersion` and `writeVersion` still match `fence`.
    /// Returns `true` if rollback was applied, `false` if superseded by a newer write or login change.
    @discardableResult
    public func rollbackWrite<T>(
        to previousValue: T?,
        fence: GatewayWriteFence
    ) -> Bool {
        let key = Key(accountId: fence.accountId, section: fence.section)
        if let currentCount = inFlightWriteCounts[key], currentCount > 0 {
            inFlightWriteCounts[key] = currentCount - 1
            if inFlightWriteCounts[key] == 0 {
                inFlightWriteCounts.removeValue(forKey: key)
            }
        }
        guard isWriteCurrent(fence) else {
            return false
        }
        if let previousValue, !fence.section.bypassesDisplayCache {
            storeEntry(previousValue, for: key, loginVersion: fence.loginVersion)
        } else {
            entries.removeValue(forKey: key)
            insertionOrder.removeAll { $0 == key }
        }
        changeCounter &+= 1
        return true
    }

    public func isWriteCurrent(_ fence: GatewayWriteFence) -> Bool {
        let key = Key(accountId: fence.accountId, section: fence.section)
        return currentLoginVersion(for: fence.accountId) == fence.loginVersion
            && (writeVersions[key] ?? 0) == fence.writeVersion
    }

    private func storeEntry(_ value: Any, for key: Key, loginVersion: UInt64) {
        entries[key] = CacheEntry(value: value, savedAt: clock(), loginVersion: loginVersion)
        insertionOrder.removeAll { $0 == key }
        insertionOrder.append(key)
        while insertionOrder.count > maxEntries {
            let oldest = insertionOrder.removeFirst()
            entries.removeValue(forKey: oldest)
        }
    }
}
