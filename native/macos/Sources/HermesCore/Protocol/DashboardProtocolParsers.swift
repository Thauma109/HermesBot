import Foundation

// MARK: - Normalized Dashboard WebSocket Event Frame

/// Normalized representation of an incoming Hermes Dashboard WebSocket event frame.
/// Supports both canonical v1.0 JSON-RPC notifications:
///   `{ "jsonrpc": "2.0", "method": "event", "params": { "type": "message.delta", "session_id": "...", "payload": { ... } } }`
/// and legacy/flat event envelopes:
///   `{ "event": "message.delta", "data": { "session_id": "...", ... } }`
public struct ParsedDashboardFrame {
    public let eventType: String
    public let sessionId: String
    public let storedSessionId: String
    public let payload: [String: Any]
    public let isCanonicalEventMethod: Bool

    public init(
        eventType: String,
        sessionId: String,
        storedSessionId: String = "",
        payload: [String: Any],
        isCanonicalEventMethod: Bool
    ) {
        self.eventType = eventType
        self.sessionId = sessionId
        self.storedSessionId = storedSessionId
        self.payload = payload
        self.isCanonicalEventMethod = isCanonicalEventMethod
    }
}

public enum DashboardFrameParser {
    /// Parses a raw JSON-RPC notification or legacy event packet.
    public static func parse(_ packet: [String: Any]) -> ParsedDashboardFrame? {
        let method = JSONHelper.str(packet["method"])
        if method == "event" {
            let params = JSONHelper.dict(packet["params"])
            let eventType = JSONHelper.str(params["type"] ?? params["event"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !eventType.isEmpty else { return nil }
            let payload: [String: Any]
            if let nested = params["payload"] as? [String: Any] {
                payload = nested
            } else if let nestedData = params["data"] as? [String: Any] {
                payload = nestedData
            } else {
                payload = params
            }
            let sessionId = JSONHelper.str(params["session_id"]).isEmpty
                ? JSONHelper.str(payload["session_id"])
                : JSONHelper.str(params["session_id"])
            let storedSessionId = JSONHelper.str(params["stored_session_id"]).isEmpty
                ? JSONHelper.str(payload["stored_session_id"])
                : JSONHelper.str(params["stored_session_id"])
            return ParsedDashboardFrame(
                eventType: eventType,
                sessionId: sessionId,
                storedSessionId: storedSessionId,
                payload: payload,
                isCanonicalEventMethod: true
            )
        }

        let flatEvent = JSONHelper.str(packet["event"] ?? packet["type"] ?? method).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !flatEvent.isEmpty else { return nil }
        let payload = JSONHelper.dict(packet["data"] ?? packet["payload"] ?? packet["params"])
        let sessionId = JSONHelper.str(payload["session_id"]).isEmpty
            ? JSONHelper.str(packet["session_id"])
            : JSONHelper.str(payload["session_id"])
        let storedSessionId = JSONHelper.str(payload["stored_session_id"]).isEmpty
            ? JSONHelper.str(packet["stored_session_id"])
            : JSONHelper.str(payload["stored_session_id"])
        return ParsedDashboardFrame(
            eventType: flatEvent,
            sessionId: sessionId,
            storedSessionId: storedSessionId,
            payload: payload,
            isCanonicalEventMethod: false
        )
    }

    /// Mirrors `matchesTurnFrameSession` in `src/main/hermes/hermesDashboardSend.ts`.
    public static func matchesTurnSession(
        _ frame: ParsedDashboardFrame,
        runtimeSessionId: String,
        storedSessionId: String
    ) -> Bool {
        let sid = frame.sessionId
        let stored = frame.storedSessionId
        switch frame.eventType {
        case "request.cancel", "session.title", "session.updated":
            return sid.isEmpty || sid == runtimeSessionId || sid == storedSessionId
        case "approval.cancelled":
            return sid == runtimeSessionId || stored == storedSessionId || sid == storedSessionId
        default:
            if sid.isEmpty { return !frame.isCanonicalEventMethod }
            return sid == runtimeSessionId || sid == storedSessionId
        }
    }

    /// Converts a parsed Dashboard frame into a `GatewayStreamEvent` when applicable.
    public static func toStreamEvent(_ frame: ParsedDashboardFrame, runtimeSessionId: String) -> GatewayStreamEvent? {
        let data = frame.payload
        switch frame.eventType {
        case "message.delta":
            let delta = JSONHelper.str(data["delta"] ?? data["text"] ?? data["content"])
            return delta.isEmpty ? nil : .textDelta(delta)
        case "message.interim":
            let full = JSONHelper.str(data["text"] ?? data["content"])
            return full.isEmpty ? nil : .textReplace(full)
        case "reasoning.delta", "thinking.delta":
            let delta = JSONHelper.str(data["delta"] ?? data["text"])
            return delta.isEmpty ? nil : .reasoningDelta(delta)
        case "tool.start", "tool.progress", "tool.complete":
            let rawId = JSONHelper.str(data["tool_call_id"] ?? data["id"])
            let tid = rawId.isEmpty ? UUID().uuidString : rawId
            let tname = JSONHelper.str(data["tool_name"] ?? data["name"])
            let summary = formatToolProgressSummary(data)
            let status: ToolStatus = frame.eventType == "tool.complete"
                ? (JSONHelper.bool(data["is_error"]) == true ? .errored : .completed)
                : .running
            return .toolUpdate(ToolCallView(
                id: tid,
                name: tname.isEmpty ? "tool" : tname,
                status: status,
                summary: summary
            ))
        case "subagent.spawn_requested", "subagent.start", "subagent.progress",
             "subagent.thinking", "subagent.tool", "subagent.complete":
            let delegationId = JSONHelper.str(data["delegation_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let taskIndex = JSONHelper.int(data["task_index"])
            let rawSubagentId = JSONHelper.str(data["subagent_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let subagentId: String
            if !rawSubagentId.isEmpty {
                subagentId = rawSubagentId
            } else if !delegationId.isEmpty, let taskIndex {
                subagentId = "\(delegationId):\(taskIndex)"
            } else if let taskIndex {
                subagentId = "subagent-\(taskIndex)"
            } else {
                return nil
            }
            let defaultStatus: String
            switch frame.eventType {
            case "subagent.spawn_requested": defaultStatus = "queued"
            case "subagent.complete": defaultStatus = "completed"
            default: defaultStatus = "running"
            }
            let statusStr = JSONHelper.str(data["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let goalStr = JSONHelper.str(data["goal"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let modelStr = JSONHelper.str(data["model"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let lastToolStr = JSONHelper.str(data["tool_name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let summaryStr = JSONHelper.str(data["summary"] ?? data["result"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return .subagentUpdate(SubagentView(
                id: subagentId,
                subagentId: subagentId,
                delegationId: delegationId.isEmpty ? nil : delegationId,
                goal: goalStr.isEmpty ? "子代理任务" : goalStr,
                status: statusStr.isEmpty ? defaultStatus : statusStr,
                model: modelStr.isEmpty ? nil : modelStr,
                toolCount: JSONHelper.int(data["tool_count"]),
                lastTool: lastToolStr.isEmpty ? nil : lastToolStr,
                result: summaryStr.isEmpty ? nil : String(summaryStr.prefix(8000))
            ))
        case "status.update":
            let code = JSONHelper.str(data["status"] ?? data["code"])
            let statusText = JSONHelper.str(data["message"] ?? data["text"])
            return .activity(code: code.isEmpty ? "working" : code, text: statusText.isEmpty ? nil : statusText)
        case "approval.request":
            let reqId = JSONHelper.str(data["request_id"] ?? data["id"])
            guard !reqId.isEmpty else { return nil }
            let tool = JSONHelper.str(data["tool_name"] ?? data["tool"])
            let cmd = JSONHelper.str(data["command"] ?? data["preview"] ?? data["arguments"])
            let desc = JSONHelper.str(data["description"])
            let risk = JSONHelper.str(data["risk_level"])
            return .approvalRequired(ApprovalRequest(
                id: reqId,
                sessionId: runtimeSessionId,
                toolName: tool.isEmpty ? "shell" : tool,
                command: cmd,
                description: desc.isEmpty ? nil : desc,
                riskLevel: risk.isEmpty ? nil : risk
            ))
        case "approval.settled", "approval.cancelled":
            let reqId = JSONHelper.str(data["request_id"] ?? data["id"])
            return reqId.isEmpty ? nil : .approvalSettled(id: reqId)
        case "clarify.request":
            let reqId = JSONHelper.str(data["request_id"] ?? data["id"])
            guard !reqId.isEmpty else { return nil }
            let q = JSONHelper.str(data["question"] ?? data["prompt"])
            let opts = JSONHelper.array(data["options"]).map { JSONHelper.str($0) }.filter { !$0.isEmpty }
            return .clarifyRequired(ClarifyRequest(
                id: reqId,
                sessionId: runtimeSessionId,
                question: q,
                options: opts
            ))
        case "clarify.settled":
            let reqId = JSONHelper.str(data["request_id"] ?? data["id"])
            return reqId.isEmpty ? nil : .clarifySettled(id: reqId)
        case "session.title":
            let title = JSONHelper.str(data["title"])
            return title.isEmpty ? nil : .sessionTitle(title)
        case "session.usage", "session.info":
            let used = JSONHelper.int(data["context_tokens"] ?? data["used"])
            let limit = JSONHelper.int(data["context_limit"] ?? data["limit"])
            let usage = (used != nil && limit != nil) ? ContextUsage(used: used!, limit: limit!) : nil
            let model = JSONHelper.str(data["model"])
            let cwd = JSONHelper.str(data["cwd"])
            let tps = JSONHelper.double(data["tokens_per_second"])
            return .sessionDetails(SessionDetails(
                usage: usage,
                title: JSONHelper.str(data["title"]).isEmpty ? nil : JSONHelper.str(data["title"]),
                cwd: cwd.isEmpty ? nil : cwd,
                model: model.isEmpty ? nil : model,
                tokensPerSecond: tps
            ))
        case "message.complete":
            let finalText = JSONHelper.str(data["text"] ?? data["content"])
            return .completed(finalText: finalText.isEmpty ? nil : finalText)
        case "error":
            let msg = JSONHelper.str(data["message"] ?? data["error"])
            return .failed(msg.isEmpty ? "网关返回未知错误" : msg)
        default:
            return nil
        }
    }

    private static func formatToolProgressSummary(_ data: [String: Any]) -> String? {
        let message = JSONHelper.str(data["summary"] ?? data["message"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let ratio: String?
        if let pct = JSONHelper.double(data["percent"]), pct.isFinite {
            ratio = "\(max(0, min(100, Int(pct.rounded()))))%"
        } else if let progress = JSONHelper.int(data["progress"]), let total = JSONHelper.int(data["total"]), total > 0 {
            ratio = "\(progress)/\(total)"
        } else if let progress = JSONHelper.int(data["progress"]) {
            ratio = "\(progress)"
        } else {
            ratio = nil
        }
        let parts = [message, ratio ?? ""].filter { !$0.isEmpty }
        guard !parts.isEmpty else { return nil }
        return String(parts.joined(separator: " · ").prefix(240))
    }
}

// MARK: - Hermes Transcript Sanitizer (mirrors src/shared/hermesChatVisibility.ts & hermesTranscriptMapper.ts)

public enum HermesTranscriptSanitizer {
    private static let silenceMarkers: Set<String> = [
        "[SILENT]", "SILENT", "NO_REPLY", "NO REPLY", "[静默]", "静默", "[沉默]", "沉默", "[审核]", "审核"
    ]

    private static let internalDisplayKinds: Set<String> = [
        "hidden", "internal_notification", "model_switch", "personality_switch",
        "auto_continue", "process_complete", "async_delegation_complete"
    ]

    public static func displayMetadata(_ value: Any?) -> [String: Any] {
        if let dict = value as? [String: Any] { return dict }
        if let str = value as? String,
           let data = str.data(using: .utf8),
           let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return parsed
        }
        return [:]
    }

    public static func isHiddenRow(_ row: [String: Any], meta: [String: Any]? = nil) -> Bool {
        let kind = JSONHelper.str(row["display_kind"]).trimmingCharacters(in: .whitespacesAndNewlines)
        if internalDisplayKinds.contains(kind) { return true }
        let m = meta ?? displayMetadata(row["display_metadata"])
        if JSONHelper.bool(m["model_only"]) == true { return true }
        return false
    }

    public static func stripInterfaceNote(_ text: String) -> String {
        guard let regex = try? NSRegularExpression(
            pattern: #"(?:^|\r?\n)\[System: This conversation is now being answered on a different interface: [^\r\n]+ — any earlier interface guidance in this conversation is superseded — follow "#,
            options: []
        ) else { return text }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        if let match = regex.firstMatch(in: text, options: [], range: range),
           let swiftRange = Range(match.range, in: text) {
            return String(text[..<swiftRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return text
    }

    public static func isLegacySystemPrompt(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("[System:") { return true }
        if trimmed.range(of: #"^\[Background process \S+ heartbeat #\d+ "#, options: .regularExpression) != nil { return true }
        if trimmed.range(of: #"^\[ASYNC DELEGATION BATCH COMPLETE — deleg_[\da-f]+\](?:\r?\n|$)"#, options: .regularExpression) != nil { return true }
        if trimmed.range(of: #"^Message from 🤖 [^\r\n]+ \(@hermes\):"#, options: .regularExpression) != nil { return true }
        return false
    }

    private static func silenceCandidate(_ text: String) -> String {
        guard text.count <= 64 else { return "" }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let collapsed = trimmed.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"^\[\s+"#, with: "[", options: .regularExpression)
            .replacingOccurrences(of: #"\s+\]$"#, with: "]", options: .regularExpression)
        return collapsed.uppercased()
    }

    public static func visibleReplyText(_ text: String, streaming: Bool = false) -> String {
        var endTrimmed = text
        while let last = endTrimmed.last, last.isWhitespace || last.isNewline {
            endTrimmed.removeLast()
        }
        let lastNewlineIdx = endTrimmed.lastIndex(of: "\n")
        let lastLine: String
        if let idx = lastNewlineIdx {
            lastLine = String(endTrimmed[endTrimmed.index(after: idx)...])
        } else {
            lastLine = endTrimmed
        }
        let candidate = silenceCandidate(lastLine)
        guard !candidate.isEmpty else { return text }
        let hide: Bool
        if streaming {
            hide = silenceMarkers.contains { $0.hasPrefix(candidate) }
        } else {
            hide = silenceMarkers.contains(candidate)
        }
        guard hide else { return text }
        if let idx = lastNewlineIdx {
            return String(endTrimmed[..<idx]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return ""
    }

    public static func splitReasoning(_ raw: String) -> (text: String, reasoning: String) {
        var reasoningParts: [String] = []
        var text = raw
        let tags = ["think", "thinking", "reasoning", "analysis"]
        while true {
            let trimmedStart = text.drop(while: { $0.isWhitespace || $0.isNewline })
            var matchedTag: String?
            var afterOpenIdx: String.Index?
            for tag in tags {
                let openTag = "<\(tag)>"
                if trimmedStart.lowercased().hasPrefix(openTag) {
                    matchedTag = tag
                    afterOpenIdx = trimmedStart.index(trimmedStart.startIndex, offsetBy: openTag.count)
                    break
                }
            }
            guard let tag = matchedTag, let startIdx = afterOpenIdx else {
                return (text, reasoningParts.joined(separator: "\n"))
            }
            let closeTag = "</\(tag)>"
            let tail = String(trimmedStart[startIdx...])
            if let closeRange = tail.range(of: closeTag, options: .caseInsensitive) {
                let inside = String(tail[..<closeRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !inside.isEmpty { reasoningParts.append(inside) }
                text = String(tail[closeRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            } else {
                let inside = tail.trimmingCharacters(in: .whitespacesAndNewlines)
                if !inside.isEmpty { reasoningParts.append(inside) }
                return ("", reasoningParts.joined(separator: "\n"))
            }
        }
    }

    public static func sanitizePreview(_ raw: String?, maxLength: Int = 180) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        guard !isLegacySystemPrompt(raw) else { return nil }
        let stripped = visibleReplyText(stripInterfaceNote(raw)).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !stripped.isEmpty, !isLegacySystemPrompt(stripped) else { return nil }
        let singleLine = stripped.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        if singleLine.count > maxLength {
            return String(singleLine.prefix(maxLength)) + "…"
        }
        return singleLine
    }
}

public enum VisibleSessionRowMapper {
    public static func mapRows(_ rawRows: [[String: Any]]) -> [SessionSummary] {
        var result: [SessionSummary] = []
        var seenIds: Set<String> = []

        for row in rawRows {
            let rawTitle = JSONHelper.str(row["title"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let isHidden = JSONHelper.bool(row["hidden"]) == true
            if isHidden && rawTitle.hasPrefix("Group:") {
                continue
            }

            var modelConfig: [String: Any] = [:]
            if let dict = row["model_config"] as? [String: Any] {
                modelConfig = dict
            } else if let strConfig = row["model_config"] as? String,
                      let data = strConfig.data(using: .utf8),
                      let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                modelConfig = parsed
            }
            if JSONHelper.bool(modelConfig["room_plumbing"]) == true {
                continue
            }

            let resolvedId = JSONHelper.str(row["resolved_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let rawId = JSONHelper.str(row["id"] ?? row["session_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let id = resolvedId.isEmpty ? rawId : resolvedId
            guard !id.isEmpty, seenIds.insert(id).inserted else { continue }

            let rootTitle = JSONHelper.str(row["root_title"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let normalizedTitle: String
            if rootTitle == "Bot Chat" {
                normalizedTitle = "Bot Chat"
            } else if !rawTitle.isEmpty {
                normalizedTitle = rawTitle
            } else if !rootTitle.isEmpty {
                normalizedTitle = rootTitle
            } else {
                // Never fabricate "Bot Chat" for untitled rows — mirrors hermesDashboardSessionData.ts:69
                normalizedTitle = ""
            }

            let rootIdCandidate = JSONHelper.str(row["root_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let effectiveRootId = (!rootIdCandidate.isEmpty ? rootIdCandidate : rawId)
            let rootId = (effectiveRootId != id && !effectiveRootId.isEmpty) ? effectiveRootId : nil

            let modelStr = JSONHelper.str(row["model"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let sourceStr = JSONHelper.str(row["source"]).trimmingCharacters(in: .whitespacesAndNewlines)
            // Hermes Gateway returns `last_active` and `started_at` (plus legacy `updated_at`/`last_activity_at`/`created_at`)
            let updatedAt = JSONHelper.date(
                row["last_active"] ?? row["updated_at"] ?? row["last_activity_at"] ?? row["started_at"] ?? row["created_at"]
            ) ?? Date.distantPast
            let preview = HermesTranscriptSanitizer.sanitizePreview(row["preview"] as? String)

            result.append(SessionSummary(
                id: id,
                title: normalizedTitle,
                model: modelStr.isEmpty ? nil : modelStr,
                updatedAt: updatedAt == .distantPast ? Date() : updatedAt,
                messageCount: JSONHelper.int(row["message_count"]),
                toolCallCount: JSONHelper.int(row["tool_call_count"]),
                preview: preview,
                pinned: JSONHelper.bool(row["pinned"]) ?? false,
                archived: JSONHelper.bool(row["archived"]) ?? false,
                isDraft: false,
                rootId: rootId,
                source: sourceStr.isEmpty ? nil : sourceStr
            ))
        }
        return sortRows(result)
    }

    public static func sortRows(_ rows: [SessionSummary]) -> [SessionSummary] {
        rows.enumerated().sorted { lhs, rhs in
            if lhs.element.pinned != rhs.element.pinned {
                return lhs.element.pinned && !rhs.element.pinned
            }
            if lhs.element.updatedAt != rhs.element.updatedAt {
                return lhs.element.updatedAt > rhs.element.updatedAt
            }
            return lhs.offset < rhs.offset
        }.map(\.element)
    }
}

// MARK: - Session Messages Page Mapper (parity with src/main/hermes/hermesTranscriptMapper.ts)

public enum SessionMessagesPageMapper {
    public static func mapPage(
        response: [String: Any],
        requestedLimit: Int,
        requestedOffset: Int,
        cursorFallback: Bool = false
    ) throws -> SessionMessagesPage {
        let rawList: [Any]
        if let arr = response["messages"] as? [Any] {
            rawList = arr
        } else if let arr = response["items"] as? [Any] {
            rawList = arr
        } else if let arr = response["data"] as? [Any] {
            rawList = arr
        } else {
            throw HermesError(message: "Hermes 返回的会话消息格式无效", statusCode: 502)
        }

        let rows = rawList.map(JSONHelper.dict)
        var out: [ChatMessage] = []
        var pendingTools: [ToolCallView] = []
        var pendingReasoningParts: [String] = []
        var pendingAnchor: (id: String, storedRowId: Int?, date: Date)?

        // Seed lastKnownDate from first valid row timestamp so rows without timestamps never get stamped with Date()
        var lastKnownDate: Date? = rows.lazy.compactMap { row in
            JSONHelper.date(row["timestamp"] ?? row["created_at"])
        }.first

        func flushPendingActivity() {
            if !pendingTools.isEmpty, let anchor = pendingAnchor {
                let reasoningJoined = pendingReasoningParts.joined(separator: "\n\n")
                out.append(ChatMessage(
                    id: anchor.id,
                    storedRowId: anchor.storedRowId,
                    role: .assistant,
                    text: "",
                    reasoning: reasoningJoined.isEmpty ? nil : reasoningJoined,
                    createdAt: anchor.date,
                    delivery: .sent,
                    tools: pendingTools
                ))
            }
            pendingTools = []
            pendingReasoningParts = []
            pendingAnchor = nil
        }

        for (index, row) in rows.enumerated() {
            let meta = HermesTranscriptSanitizer.displayMetadata(row["display_metadata"])
            if HermesTranscriptSanitizer.isHiddenRow(row, meta: meta) {
                continue
            }

            let roleRaw = JSONHelper.str(row["role"]).lowercased()
            let hasProjectedDisplay = row["display_content"] is String || row["display_content"] is [Any]
            let primaryContent = hasProjectedDisplay ? row["display_content"] : (row["content"] ?? row["text"])

            let parsedDate = JSONHelper.date(row["timestamp"] ?? row["created_at"])
            let rowDate: Date
            if let parsedDate {
                rowDate = parsedDate
                lastKnownDate = parsedDate
            } else if let last = lastKnownDate {
                rowDate = last.addingTimeInterval(Double(index + 1) * 0.001)
            } else {
                rowDate = Date(timeIntervalSince1970: Double(index + 1))
            }

            let numericRowId = JSONHelper.int(row["id"] ?? row["row_id"] ?? row["message_id"]).flatMap { $0 > 0 ? $0 : nil }
            let rawId = JSONHelper.str(row["id"] ?? row["message_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let stableId = rawId.isEmpty ? "hermes_idx_\(index)" : rawId

            if roleRaw == "tool" {
                if pendingAnchor == nil {
                    pendingAnchor = (id: stableId, storedRowId: numericRowId, date: rowDate)
                }
                let callId = JSONHelper.str(row["tool_call_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let effectiveCallId = callId.isEmpty ? "tool_\(index)" : callId
                let toolName = JSONHelper.str(row["tool_name"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let isError = JSONHelper.bool(row["is_error"]) == true
                let status: ToolStatus = isError ? .errored : .completed
                let rawOut = extractMessageText(primaryContent).trimmingCharacters(in: .whitespacesAndNewlines)
                let summary = rawOut.isEmpty ? nil : String(rawOut.prefix(140))

                if let existingIdx = pendingTools.firstIndex(where: { $0.id == effectiveCallId }) {
                    pendingTools[existingIdx].status = status
                    if (pendingTools[existingIdx].summary?.isEmpty ?? true), let summary {
                        pendingTools[existingIdx].summary = summary
                    }
                } else {
                    pendingTools.append(ToolCallView(
                        id: effectiveCallId,
                        name: toolName.isEmpty ? "tool" : toolName,
                        status: status,
                        summary: summary
                    ))
                }
                continue
            }

            if roleRaw == "user" {
                let rawText = HermesTranscriptSanitizer.stripInterfaceNote(extractMessageText(primaryContent))
                if !hasProjectedDisplay && HermesTranscriptSanitizer.isLegacySystemPrompt(rawText) {
                    continue
                }
                let extracted = extractInlineDataUrlImages(from: rawText)
                var attachments = extracted.attachments
                appendUniqueAttachments(extractAttachments(from: row), to: &attachments)
                let text = extracted.text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty || !attachments.isEmpty else { continue }

                flushPendingActivity()
                let isSteer = (JSONHelper.str(row["display_kind"]).lowercased() == "steer")
                    || (JSONHelper.bool(row["hermes_steer"] ?? row["is_steer"]) ?? false)
                out.append(ChatMessage(
                    id: stableId,
                    storedRowId: numericRowId,
                    role: .user,
                    text: text,
                    createdAt: rowDate,
                    delivery: .sent,
                    attachments: attachments,
                    isSteer: isSteer
                ))
                continue
            }

            if roleRaw == "assistant" {
                let rawContentText = extractMessageText(primaryContent).trimmingCharacters(in: .whitespacesAndNewlines)
                let split = HermesTranscriptSanitizer.splitReasoning(rawContentText)
                let storedReasoning = JSONHelper.str(row["reasoning_content"] ?? row["reasoning"] ?? row["thinking"])
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let blockReasoning = extractContentReasoning(primaryContent).trimmingCharacters(in: .whitespacesAndNewlines)
                let reasoning = !storedReasoning.isEmpty ? storedReasoning : (!split.reasoning.isEmpty ? split.reasoning : blockReasoning)
                if !reasoning.isEmpty {
                    pendingReasoningParts.append(String(reasoning.prefix(24_000)))
                }

                let rawToolCalls = JSONHelper.array(row["tool_calls"]).map(JSONHelper.dict)
                if !reasoning.isEmpty || !rawToolCalls.isEmpty {
                    if pendingAnchor == nil {
                        pendingAnchor = (id: stableId, storedRowId: numericRowId, date: rowDate)
                    }
                }
                for tc in rawToolCalls {
                    let fn = JSONHelper.dict(tc["function"])
                    let tcId = JSONHelper.str(tc["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    let resolvedTcId = tcId.isEmpty ? "tc_\(pendingTools.count)" : tcId
                    let name = JSONHelper.str(fn["name"] ?? tc["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    let argsStr = JSONHelper.str(fn["arguments"] ?? tc["arguments"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    let item = ToolCallView(
                        id: resolvedTcId,
                        name: name.isEmpty ? "tool" : name,
                        status: .completed,
                        summary: argsStr.isEmpty ? nil : String(argsStr.prefix(140))
                    )
                    if !pendingTools.contains(where: { $0.id == resolvedTcId }) {
                        pendingTools.append(item)
                    }
                }

                let visibleText = HermesTranscriptSanitizer.visibleReplyText(split.text)
                let extracted = extractInlineDataUrlImages(from: visibleText)
                var attachments = extracted.attachments
                appendUniqueAttachments(extractAttachments(from: row), to: &attachments)
                let finalText = extracted.text.trimmingCharacters(in: .whitespacesAndNewlines)

                // Intermediate tool-only assistant rows stay folded onto the next visible assistant reply
                guard !finalText.isEmpty || !attachments.isEmpty else { continue }

                let combinedReasoning = pendingReasoningParts.joined(separator: "\n\n")
                out.append(ChatMessage(
                    id: stableId,
                    storedRowId: numericRowId,
                    role: .assistant,
                    text: finalText,
                    reasoning: combinedReasoning.isEmpty ? nil : combinedReasoning,
                    createdAt: rowDate,
                    delivery: .sent,
                    attachments: attachments,
                    tools: pendingTools
                ))
                pendingTools = []
                pendingReasoningParts = []
                pendingAnchor = nil
            }
        }

        flushPendingActivity()

        let paginationObj = JSONHelper.dict(response["pagination"])
        let hasPaginationCursorKey = paginationObj["next_cursor"] != nil
            || paginationObj["nextCursor"] != nil
            || paginationObj["has_more"] != nil
        let rawCursor = JSONHelper.str(paginationObj["next_cursor"] ?? paginationObj["nextCursor"])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let nextCursor: String? = (hasPaginationCursorKey && !rawCursor.isEmpty) ? rawCursor : nil
        let explicitHasMore = JSONHelper.bool(paginationObj["has_more"])

        let hasMore: Bool
        let nextOffset: Int?
        if explicitHasMore == false {
            hasMore = false
            nextOffset = nil
        } else if rows.count >= requestedLimit || (explicitHasMore == true && nextCursor != nil) {
            hasMore = true
            nextOffset = requestedOffset + rows.count
        } else {
            hasMore = false
            nextOffset = nil
        }

        return SessionMessagesPage(
            messages: out,
            pagination: SessionPaginationState(
                nextOffset: nextOffset,
                nextCursor: nextCursor,
                hasMore: hasMore,
                cursorFallback: cursorFallback
            )
        )
    }

    public static func extractMessageText(_ raw: Any?) -> String {
        if let s = raw as? String { return s }
        if let parts = raw as? [Any] {
            return parts.compactMap { elem -> String? in
                if let s = elem as? String { return s }
                guard let part = elem as? [String: Any] else { return nil }
                let type = JSONHelper.str(part["type"]).lowercased()
                if type == "reasoning" || type == "thinking" || type == "analysis" {
                    return nil
                }
                if type.isEmpty || type == "text" || type == "output_text" || type == "input_text" {
                    let t = JSONHelper.str(part["text"])
                    return t.isEmpty ? nil : t
                }
                return nil
            }.joined(separator: "\n")
        }
        return ""
    }

    private static func extractContentReasoning(_ raw: Any?) -> String {
        guard let parts = raw as? [Any] else { return "" }
        return parts.compactMap { elem -> String? in
            guard let part = elem as? [String: Any] else { return nil }
            let type = JSONHelper.str(part["type"]).lowercased()
            guard type == "reasoning" || type == "thinking" || type == "analysis" else { return nil }
            let val = JSONHelper.str(part["text"] ?? part["reasoning"] ?? part["thinking"])
            return val.isEmpty ? nil : val
        }.joined(separator: "\n")
    }

    private static func extractInlineDataUrlImages(from markdown: String) -> (text: String, attachments: [AttachmentItem]) {
        guard markdown.contains("data:image/") else { return (markdown, []) }
        guard let regex = try? NSRegularExpression(
            pattern: #"!\[([^\[\]]*)\]\((data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+))\)"#,
            options: []
        ) else {
            return (markdown, [])
        }
        let ns = markdown as NSString
        let matches = regex.matches(in: markdown, options: [], range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return (markdown, []) }

        var attachments: [AttachmentItem] = []
        var cleaned = markdown
        for (idx, match) in matches.enumerated().reversed() {
            let alt = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            let mime = ns.substring(with: match.range(at: 3)).lowercased()
            let b64 = ns.substring(with: match.range(at: 4))
            if mime != "image/svg+xml" {
                let ext = mime.split(separator: "/").last.map(String.init) ?? "png"
                let name = alt.isEmpty ? "hermes-image-\(idx + 1).\(ext)" : HermesValidation.sanitizeDownloadFilename(alt)
                attachments.insert(AttachmentItem(
                    name: name,
                    mimeType: mime,
                    isImage: true,
                    remotePath: nil,
                    base64Data: b64
                ), at: 0)
                if let range = Range(match.range, in: cleaned) {
                    cleaned.replaceSubrange(range, with: "")
                }
            }
        }
        return (cleaned.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression), attachments)
    }

    private static func appendUniqueAttachments(_ incoming: [AttachmentItem], to target: inout [AttachmentItem]) {
        var seenRemote = Set(target.compactMap(\.remotePath))
        var seenBase64 = Set(target.compactMap(\.base64Data))
        for item in incoming {
            if let rp = item.remotePath, !rp.isEmpty {
                guard seenRemote.insert(rp).inserted else { continue }
            } else if let b64 = item.base64Data, !b64.isEmpty {
                guard seenBase64.insert(b64).inserted else { continue }
            }
            target.append(item)
        }
    }

    public static func extractAttachments(from row: [String: Any]) -> [AttachmentItem] {
        var out: [AttachmentItem] = []
        var seenPaths: Set<String> = []

        func appendItem(name: String?, mime: String?, isImage: Bool, remotePath: String?, base64: String? = nil) {
            let trimmedRemote = remotePath?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let rp = trimmedRemote, !rp.isEmpty {
                guard seenPaths.insert(rp).inserted else { return }
            }
            let fallbackName = trimmedRemote.flatMap { URL(string: $0)?.lastPathComponent } ?? (isImage ? "image.png" : "attachment")
            let cleanName = HermesValidation.sanitizeDownloadFilename((name?.isEmpty == false ? name : nil) ?? fallbackName)
            out.append(AttachmentItem(
                name: cleanName,
                mimeType: (mime?.isEmpty == false ? mime! : (isImage ? "image/png" : "application/octet-stream")),
                isImage: isImage,
                remotePath: trimmedRemote,
                base64Data: base64
            ))
        }

        let meta = HermesTranscriptSanitizer.displayMetadata(row["display_metadata"])
        let attachmentSources: [Any?] = [
            row["media"], row["attachments"], row["files"],
            meta["media"], meta["attachments"], meta["files"]
        ]
        for source in attachmentSources {
            for rawItem in JSONHelper.array(source).map(JSONHelper.dict) {
                let kind = JSONHelper.str(rawItem["kind"] ?? rawItem["type"]).lowercased()
                let mime = JSONHelper.str(rawItem["mime_type"] ?? rawItem["mimeType"])
                let isImage = kind == "image" || mime.lowercased().hasPrefix("image/")
                let path = JSONHelper.str(rawItem["path"] ?? rawItem["url"] ?? rawItem["remote_path"] ?? rawItem["file_path"])
                let name = JSONHelper.str(rawItem["name"] ?? rawItem["filename"])
                if !path.isEmpty {
                    if path.hasPrefix("data:image/"), let commaIdx = path.firstIndex(of: ",") {
                        let header = String(path[..<commaIdx])
                        let dataMime = header.replacingOccurrences(of: "data:", with: "").replacingOccurrences(of: ";base64", with: "")
                        let b64 = String(path[path.index(after: commaIdx)...])
                        appendItem(name: name.isEmpty ? "image.png" : name, mime: dataMime, isImage: true, remotePath: nil, base64: b64)
                    } else {
                        appendItem(name: name, mime: mime, isImage: isImage, remotePath: path)
                    }
                }
            }
        }

        for contentCandidate in [row["display_content"], row["content"]] {
            if let parts = contentCandidate as? [Any] {
                for rawPart in parts {
                    guard let part = rawPart as? [String: Any] else { continue }
                    let type = JSONHelper.str(part["type"]).lowercased()
                    if type == "image_url" || type == "input_image" || type == "image" {
                        let imgObj = JSONHelper.dict(part["image_url"])
                        let urlStr = JSONHelper.str(imgObj["url"] ?? part["url"] ?? part["path"])
                        guard !urlStr.isEmpty else { continue }
                        if urlStr.hasPrefix("data:image/"), let commaIdx = urlStr.firstIndex(of: ",") {
                            let header = String(urlStr[..<commaIdx])
                            let mime = header.replacingOccurrences(of: "data:", with: "").replacingOccurrences(of: ";base64", with: "")
                            let b64 = String(urlStr[urlStr.index(after: commaIdx)...])
                            appendItem(name: "image.png", mime: mime, isImage: true, remotePath: nil, base64: b64)
                        } else {
                            appendItem(name: nil, mime: "image/png", isImage: true, remotePath: urlStr)
                        }
                    }
                }
            }
        }
        return out
    }
}

// MARK: - Session Mutation Receipt Validator

/// Mirrors `matchesSessionMutationReceipt` in `src/shared/hermesSessionMutation.ts`.
public enum SessionMutationReceiptValidator {
    public static func matchesRewindReceipt(
        _ result: [String: Any],
        sessionId: String,
        targetMessageId: Int,
        requestId: String? = nil,
        profile: String? = nil
    ) -> Bool {
        guard !result.isEmpty else { return false }
        if result["error"] != nil { return false }
        for negativeFlag in ["ok", "success", "applied", "accepted", "committed", "rewound"] {
            if JSONHelper.bool(result[negativeFlag]) == false { return false }
        }
        if JSONHelper.bool(result["deferred"]) == true { return false }

        if let profile, let respProfile = result["profile"] as? String, respProfile != profile {
            return false
        }
        if let status = result["status"] as? String {
            if status != "committed" { return false }
        }
        if let op = result["operation"] as? String, op != "rewind" {
            return false
        }
        if let requestId, let respReqId = result["request_id"] as? String, respReqId != requestId {
            return false
        }
        if let respSessionId = result["session_id"] as? String, respSessionId != sessionId {
            return false
        }
        if let respCamelSessionId = result["sessionId"] as? String, respCamelSessionId != sessionId {
            return false
        }
        if let respStored = result["stored_session_id"] as? String, respStored != sessionId {
            return false
        }

        if result["rewound_count"] != nil {
            guard let cnt = JSONHelper.int(result["rewound_count"]), cnt >= 1 else { return false }
        }
        if result["rewoundCount"] != nil {
            guard let cnt = JSONHelper.int(result["rewoundCount"]), cnt >= 0 else { return false }
        }

        for headKey in ["new_head_id", "newHeadId"] {
            if let rawHead = result[headKey], !(rawHead is NSNull) {
                guard let head = JSONHelper.int(rawHead), head >= 0, head < targetMessageId else {
                    return false
                }
            }
        }

        if let rawTarget = result["target_message"], !(rawTarget is NSNull) {
            guard let target = rawTarget as? [String: Any] else { return false }
            if let targetSid = target["session_id"] as? String, targetSid != sessionId {
                return false
            }
            if let targetRole = target["role"] as? String, targetRole != "user" {
                return false
            }
            if let targetId = target["id"] {
                if JSONHelper.int(targetId) != targetMessageId && JSONHelper.str(targetId) != String(targetMessageId) {
                    return false
                }
            }
        }

        for idKey in ["target_message_id", "targetMessageId"] {
            if let rawId = result[idKey] {
                if JSONHelper.int(rawId) != targetMessageId && JSONHelper.str(rawId) != String(targetMessageId) {
                    return false
                }
            }
        }

        let hasExplicitConfirmation = result["rewound_count"] != nil
            || (result["status"] as? String) == "committed"
            || JSONHelper.bool(result["ok"]) == true
            || JSONHelper.bool(result["success"]) == true
            || JSONHelper.bool(result["committed"]) == true
            || JSONHelper.bool(result["applied"]) == true
            || JSONHelper.bool(result["rewound"]) == true
        return hasExplicitConfirmation
    }
}
