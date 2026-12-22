import Foundation

// MARK: - HISTORY-1 Session History Concurrency Guard

/// Captures ownership and version metadata when starting any session history read
/// (initial load, refresh, pagination, archive search, or prefetch).
public struct HistoryReadToken: Equatable, Sendable {
    public let accountId: String
    public let loginVersion: UInt64
    public let sessionId: String
    public let historyVersion: UInt64

    public init(accountId: String, loginVersion: UInt64, sessionId: String, historyVersion: UInt64) {
        self.accountId = accountId
        self.loginVersion = loginVersion
        self.sessionId = sessionId
        self.historyVersion = historyVersion
    }
}

public enum HistoryMergeMode: Sendable {
    /// Latest page refresh or post-rewind authoritative reload.
    case replaceLatest
    /// Loading older history pages ahead of currently displayed messages.
    case prependOlder
}

/// Enforces the `HISTORY-1` concurrency invariants from `docs/architecture.md`:
/// - Every read is scoped to `(accountId, loginVersion, sessionId, historyVersion)`.
/// - Confirmed rewind bumps `historyVersion`, immediately invalidating all in-flight older reads.
/// - Deleted sessions are tombstoned per `(accountId, loginVersion)` so stale reads can never resurrect them.
/// - Account relogin / deletion clears per-account history versions & tombstones cleanly.
public struct SessionHistoryGuard: Sendable {
    private struct SessionKey: Hashable {
        let accountId: String
        let sessionId: String
    }

    private var versions: [SessionKey: UInt64] = [:]
    private var deletedSessions: [String: Set<String>] = [:]

    public init() {}

    public func currentVersion(accountId: String, sessionId: String) -> UInt64 {
        versions[SessionKey(accountId: accountId, sessionId: sessionId)] ?? 0
    }

    public func beginRead(accountId: String, loginVersion: UInt64, sessionId: String) -> HistoryReadToken {
        HistoryReadToken(
            accountId: accountId,
            loginVersion: loginVersion,
            sessionId: sessionId,
            historyVersion: currentVersion(accountId: accountId, sessionId: sessionId)
        )
    }

    @discardableResult
    public mutating func invalidateSession(accountId: String, sessionId: String) -> UInt64 {
        let key = SessionKey(accountId: accountId, sessionId: sessionId)
        let next = (versions[key] ?? 0) &+ 1
        versions[key] = next
        return next
    }

    public mutating func markDeleted(accountId: String, sessionId: String) {
        _ = invalidateSession(accountId: accountId, sessionId: sessionId)
        deletedSessions[accountId, default: []].insert(sessionId)
    }

    public func isDeleted(accountId: String, sessionId: String) -> Bool {
        deletedSessions[accountId]?.contains(sessionId) == true
    }

    public mutating func resetAccount(_ accountId: String) {
        for key in versions.keys where key.accountId == accountId {
            versions.removeValue(forKey: key)
        }
        deletedSessions.removeValue(forKey: accountId)
    }

    /// Validates whether a completed read is still authorized to mutate messages & pagination state.
    public func canCommit(
        token: HistoryReadToken,
        currentLoginVersion: UInt64,
        accountExists: Bool
    ) -> Bool {
        guard accountExists else { return false }
        guard token.loginVersion == currentLoginVersion else { return false }
        guard !isDeleted(accountId: token.accountId, sessionId: token.sessionId) else { return false }
        return currentVersion(accountId: token.accountId, sessionId: token.sessionId) == token.historyVersion
    }

    /// Merges remote history rows with local-only messages (e.g. unsent/queued/streaming/failed turns)
    /// without duplicating messages already present in the authoritative gateway transcript.
    public static func mergeMessages(
        remote: [ChatMessage],
        existing: [ChatMessage],
        mode: HistoryMergeMode,
        preserveLocalAfterRewind: Bool = true
    ) -> [ChatMessage] {
        switch mode {
        case .prependOlder:
            let existingIds = Set(existing.map(\.id))
            let existingRows = Set(existing.compactMap(\.storedRowId))
            let uniqueOlder = remote.filter { msg in
                if existingIds.contains(msg.id) { return false }
                if let rowId = msg.storedRowId, existingRows.contains(rowId) { return false }
                return true
            }
            return uniqueOlder + existing

        case .replaceLatest:
            guard preserveLocalAfterRewind else { return remote }
            let remoteIds = Set(remote.map(\.id))
            let remoteRows = Set(remote.compactMap(\.storedRowId))
            let remoteUserTexts = Set(remote.filter { $0.role == .user }.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) })

            let preservedLocal = existing.filter { msg in
                if remoteIds.contains(msg.id) { return false }
                if let rowId = msg.storedRowId, remoteRows.contains(rowId) { return false }
                switch msg.delivery {
                case .queued, .sending, .streaming, .failed, .noReply:
                    if msg.role == .user && msg.delivery == .sending {
                        let normalized = msg.text.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !normalized.isEmpty && remoteUserTexts.contains(normalized) {
                            return false
                        }
                    }
                    return true
                case .sent, .interrupted:
                    return false
                }
            }
            return remote + preservedLocal
        }
    }
}

// MARK: - Reply Watchdog (mirrors src/renderer/src/store/replyWatchdog.ts)

/// Tracks last activity timestamp per streaming bot and flags stalled turns without auto-resending.
public struct ReplyWatchdog: Sendable {
    public static let idleLimitSeconds: TimeInterval = 3 * 60
    public static let busyLimitSeconds: TimeInterval = 15 * 60
    public static let stalledMessageZh = "很久没有收到回复，已停止等待；可以刷新会话或再发一次"
    public static let stalledMessageEn = "No response received for a while. Stopped waiting — refresh the session or try sending again."

    private var lastEventAt: [String: Date] = [:]

    public init() {}

    public mutating func touch(botId: String, at now: Date = Date()) {
        lastEventAt[botId] = now
    }

    public mutating func forget(botId: String) {
        lastEventAt.removeValue(forKey: botId)
    }

    public func lastEvent(for botId: String) -> Date? {
        lastEventAt[botId]
    }

    public static func isStalled(lastEventAt: Date, now: Date, isBusy: Bool) -> Bool {
        let limit = isBusy ? busyLimitSeconds : idleLimitSeconds
        return now.timeIntervalSince(lastEventAt) >= limit
    }

    /// Returns bot IDs among `streamingBotIds` that have exceeded the silence limit.
    /// Bots observed for the first time start their clock at `now`.
    public mutating func stalledBotIds(
        streamingBotIds: Set<String>,
        isBusy: (String) -> Bool,
        now: Date = Date()
    ) -> [String] {
        for key in lastEventAt.keys where !streamingBotIds.contains(key) {
            lastEventAt.removeValue(forKey: key)
        }
        var stalled: [String] = []
        for botId in streamingBotIds.sorted() {
            guard let last = lastEventAt[botId] else {
                lastEventAt[botId] = now
                continue
            }
            if Self.isStalled(lastEventAt: last, now: now, isBusy: isBusy(botId)) {
                stalled.append(botId)
            }
        }
        return stalled
    }
}

// MARK: - Rewind Turn Lookup (mirrors src/renderer/src/store/hermesRewind.ts)

public enum RewindTargetLookup: Equatable, Sendable {
    case ready(rowId: Int, messageId: String)
    case unsynced
    case missing
}

public enum HermesRewindHelper {
    public static func targetRow(for message: ChatMessage) -> RewindTargetLookup {
        guard message.role == .user, !message.isSteer else { return .missing }
        if let rowId = message.storedRowId, rowId > 0 {
            return .ready(rowId: rowId, messageId: message.id)
        }
        if message.delivery == .sent || message.delivery == .noReply {
            return .unsynced
        }
        return .missing
    }
}
