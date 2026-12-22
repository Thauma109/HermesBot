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

// MARK: - Visible Session Row Mapper

/// Mirrors `mapVisibleSessionRows` in `src/main/hermes/hermesDashboardSessionData.ts`.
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
                normalizedTitle = "Bot Chat"
            }

            let rootIdCandidate = JSONHelper.str(row["root_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let effectiveRootId = (!rootIdCandidate.isEmpty ? rootIdCandidate : rawId)
            let rootId = (effectiveRootId != id && !effectiveRootId.isEmpty) ? effectiveRootId : nil

            let modelStr = JSONHelper.str(row["model"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let sourceStr = JSONHelper.str(row["source"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let updatedAt = JSONHelper.date(row["updated_at"] ?? row["last_activity_at"] ?? row["created_at"]) ?? Date()

            result.append(SessionSummary(
                id: id,
                title: normalizedTitle,
                model: modelStr.isEmpty ? nil : modelStr,
                updatedAt: updatedAt,
                messageCount: JSONHelper.int(row["message_count"]),
                pinned: JSONHelper.bool(row["pinned"]) ?? false,
                archived: JSONHelper.bool(row["archived"]) ?? false,
                isDraft: false,
                rootId: rootId,
                source: sourceStr.isEmpty ? nil : sourceStr
            ))
        }
        return result
    }
}

// MARK: - Session Messages Page Mapper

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
        let messages: [ChatMessage] = rows.compactMap { row in
            let roleRaw = JSONHelper.str(row["role"]).lowercased()
            let role: MessageRole
            switch roleRaw {
            case "user": role = .user
            case "assistant": role = .assistant
            default: return nil
            }
            let text = extractMessageText(row["content"] ?? row["text"])
            let reasoningRaw = JSONHelper.str(row["reasoning"] ?? row["thinking"])
            let reasoning = reasoningRaw.isEmpty ? nil : reasoningRaw
            let numericRowId = JSONHelper.int(row["id"] ?? row["row_id"] ?? row["message_id"]).flatMap { $0 > 0 ? $0 : nil }
            let rawId = JSONHelper.str(row["id"] ?? row["message_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let id = rawId.isEmpty ? UUID().uuidString.lowercased() : rawId
            let date = JSONHelper.date(row["created_at"] ?? row["timestamp"]) ?? Date()
            let isSteer = JSONHelper.bool(row["hermes_steer"] ?? row["is_steer"]) ?? false
            let attachments = extractAttachments(from: row)
            return ChatMessage(
                id: id,
                storedRowId: numericRowId,
                role: role,
                text: text,
                reasoning: reasoning,
                createdAt: date,
                delivery: .sent,
                attachments: attachments,
                isSteer: isSteer
            )
        }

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
            messages: messages,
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
        if let parts = raw as? [[String: Any]] {
            return parts.compactMap { part in
                let type = JSONHelper.str(part["type"])
                if type == "text" || type == "output_text" || type == "input_text" {
                    return JSONHelper.str(part["text"])
                }
                return nil
            }.joined(separator: "\n")
        }
        return ""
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

        for listKey in ["media", "attachments"] {
            for rawItem in JSONHelper.array(row[listKey]).map(JSONHelper.dict) {
                let kind = JSONHelper.str(rawItem["kind"] ?? rawItem["type"]).lowercased()
                let mime = JSONHelper.str(rawItem["mime_type"] ?? rawItem["mimeType"])
                let isImage = kind == "image" || mime.lowercased().hasPrefix("image/")
                let path = JSONHelper.str(rawItem["path"] ?? rawItem["url"] ?? rawItem["remote_path"])
                let name = JSONHelper.str(rawItem["name"] ?? rawItem["filename"])
                if !path.isEmpty {
                    appendItem(name: name, mime: mime, isImage: isImage, remotePath: path)
                }
            }
        }

        if let parts = row["content"] as? [[String: Any]] {
            for part in parts {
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
