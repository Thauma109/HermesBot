import Foundation

public struct APIProbeResult: Sendable {
    public let reachable: Bool
    public let baseURL: String
    public let defaultModel: String?
    public let availableModels: [String]

    public init(reachable: Bool, baseURL: String, defaultModel: String?, availableModels: [String]) {
        self.reachable = reachable
        self.baseURL = baseURL
        self.defaultModel = defaultModel
        self.availableModels = availableModels
    }
}

/// Client for Hermes API Server (API Key / OpenAI-compatible SSE mode).
public actor HermesAPIClient {
    public init() {}

    public func probe(baseURL rawBaseURL: String, apiKey: String?, proxy: ProxyConfig = ProxyConfig()) async throws -> APIProbeResult {
        let base = try HermesValidation.normalizeAPIBaseURL(rawBaseURL)
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 15)
        defer { session.invalidateAndCancel() }

        var req = URLRequest(url: URL(string: "\(base)/v1/models")!)
        req.httpMethod = "GET"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let apiKey, !apiKey.isEmpty {
            req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        }

        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 || status == 403 {
            throw HermesError(message: "API Key 验证失败 (HTTP \(status))", statusCode: status, isAuthExpired: true)
        }
        guard (200..<300).contains(status) else {
            throw HermesError(message: "无法连接到 Hermes API Server (HTTP \(status))", statusCode: status)
        }

        let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let models = JSONHelper.array(json["data"]).map(JSONHelper.dict).compactMap { row -> String? in
            let id = JSONHelper.str(row["id"])
            return id.isEmpty ? nil : id
        }
        return APIProbeResult(
            reachable: true,
            baseURL: base,
            defaultModel: models.first ?? "hermes-agent",
            availableModels: models
        )
    }

    public func listSessions(baseURL rawBaseURL: String, apiKey: String?, proxy: ProxyConfig = ProxyConfig()) async throws -> [SessionSummary] {
        let base = try HermesValidation.normalizeAPIBaseURL(rawBaseURL)
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 15)
        defer { session.invalidateAndCancel() }

        var req = URLRequest(url: URL(string: "\(base)/api/sessions?limit=40")!)
        req.httpMethod = "GET"
        if let apiKey, !apiKey.isEmpty {
            req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return []
        }
        let rows = JSONHelper.array(json["sessions"] ?? json["data"]).map(JSONHelper.dict)
        return rows.compactMap { row in
            let id = JSONHelper.str(row["id"] ?? row["session_id"])
            guard !id.isEmpty else { return nil }
            let title = JSONHelper.str(row["title"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return SessionSummary(
                id: id,
                title: title.isEmpty ? "Bot Chat" : title,
                model: JSONHelper.str(row["model"]).isEmpty ? nil : JSONHelper.str(row["model"]),
                updatedAt: JSONHelper.date(row["updated_at"] ?? row["created_at"]) ?? Date()
            )
        }
    }

    public func stopRun(baseURL rawBaseURL: String, apiKey: String?, runId: String, proxy: ProxyConfig = ProxyConfig()) async {
        guard let base = try? HermesValidation.normalizeAPIBaseURL(rawBaseURL),
              let session = try? HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 10) else { return }
        defer { session.invalidateAndCancel() }
        let encoded = runId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? runId
        var req = URLRequest(url: URL(string: "\(base)/v1/runs/\(encoded)/stop")!)
        req.httpMethod = "POST"
        if let apiKey, !apiKey.isEmpty {
            req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        }
        _ = try? await session.data(for: req)
    }

    public func decideApproval(
        baseURL rawBaseURL: String,
        apiKey: String?,
        runId: String,
        approvalId: String,
        decision: ApprovalDecision,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let base = try HermesValidation.normalizeAPIBaseURL(rawBaseURL)
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 15)
        defer { session.invalidateAndCancel() }
        let encoded = runId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? runId
        var req = URLRequest(url: URL(string: "\(base)/v1/runs/\(encoded)/approval")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let apiKey, !apiKey.isEmpty {
            req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "approval_id": approvalId,
            "choice": decision.hermesChoice
        ])
        let (_, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw HermesError(message: "提交审批结果失败 (HTTP \(status))", statusCode: status)
        }
    }

    /// Streams via `/api/sessions/{sessionId}/chat/stream` when supported,
    /// falling back automatically to OpenAI-compatible `/v1/chat/completions` (`stream: true`).
    public func streamChat(
        baseURL rawBaseURL: String,
        apiKey: String?,
        sessionId: String?,
        model: String,
        history: [ChatMessage],
        userText: String,
        attachments: [AttachmentItem],
        proxy: ProxyConfig = ProxyConfig(),
        onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void
    ) async throws {
        let base = try HermesValidation.normalizeAPIBaseURL(rawBaseURL)
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 60)
        defer { session.invalidateAndCancel() }

        // Prefer Hermes session stream when a real sessionId exists
        if let sid = sessionId, !sid.isEmpty, !sid.hasPrefix("draft-") {
            let encoded = sid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sid
            var req = URLRequest(url: URL(string: "\(base)/api/sessions/\(encoded)/chat/stream")!)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            if let apiKey, !apiKey.isEmpty {
                req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
            }
            req.httpBody = try JSONSerialization.data(withJSONObject: [
                "message": userText,
                "model": model
            ])

            let (bytes, response) = try await session.bytes(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200..<300).contains(status) {
                try await consumeHermesSSE(bytes: bytes, sessionId: sid, onEvent: onEvent)
                return
            }
            if status != 404 && status != 405 && status != 501 {
                throw HermesError(message: "Hermes 流式请求失败 (HTTP \(status))", statusCode: status, isAuthExpired: status == 401)
            }
        }

        // OpenAI-compatible `/v1/chat/completions` streaming fallback
        var req = URLRequest(url: URL(string: "\(base)/v1/chat/completions")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        if let apiKey, !apiKey.isEmpty {
            req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        }

        var messagesPayload: [[String: Any]] = history.suffix(30).compactMap { msg in
            guard msg.role == .user || msg.role == .assistant else { return nil }
            return ["role": msg.role.rawValue, "content": msg.text]
        }

        // Append multimodal or text user turn
        let imageAttachments = attachments.filter { $0.isImage && $0.base64Data != nil }
        if !imageAttachments.isEmpty {
            var contentParts: [[String: Any]] = []
            if !userText.isEmpty {
                contentParts.append(["type": "text", "text": userText])
            }
            for img in imageAttachments {
                if let b64 = img.base64Data {
                    contentParts.append([
                        "type": "image_url",
                        "image_url": ["url": "data:\(img.mimeType);base64,\(b64)"]
                    ])
                }
            }
            messagesPayload.append(["role": "user", "content": contentParts])
        } else {
            messagesPayload.append(["role": "user", "content": userText])
        }

        let body: [String: Any] = [
            "model": model.isEmpty ? "hermes-agent" : model,
            "stream": true,
            "messages": messagesPayload
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (bytes, response) = try await session.bytes(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw HermesError(
                message: status == 401 ? "API Key 无效或已过期" : "聊天请求失败 (HTTP \(status))",
                statusCode: status,
                isAuthExpired: status == 401 || status == 403
            )
        }
        try await consumeOpenAISSE(bytes: bytes, onEvent: onEvent)
    }

    private func consumeHermesSSE(
        bytes: URLSession.AsyncBytes,
        sessionId: String,
        onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void
    ) async throws {
        var parser = SSEParser()
        for try await line in bytes.lines {
            if Task.isCancelled { break }
            if let frame = parser.feedLine(line) {
                if frame.data == "[DONE]" {
                    onEvent(.completed(finalText: nil))
                    return
                }
                handleHermesSSEFrame(frame, sessionId: sessionId, onEvent: onEvent)
            }
        }
        if let trailing = parser.flush(), trailing.data != "[DONE]" {
            handleHermesSSEFrame(trailing, sessionId: sessionId, onEvent: onEvent)
        }
        onEvent(.completed(finalText: nil))
    }

    private func handleHermesSSEFrame(
        _ frame: SSEFrame,
        sessionId: String,
        onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void
    ) {
        guard let data = frame.data.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }
        let type = frame.event != "message" ? frame.event : JSONHelper.str(json["type"])
        switch type {
        case "run.started", "start":
            let runId = JSONHelper.str(json["run_id"] ?? json["id"])
            if !runId.isEmpty { onEvent(.runStarted(runId: runId)) }
        case "delta", "message.delta", "content.delta":
            let delta = JSONHelper.str(json["delta"] ?? json["text"] ?? json["content"])
            if !delta.isEmpty { onEvent(.textDelta(delta)) }
        case "reasoning.delta", "thinking.delta":
            let delta = JSONHelper.str(json["delta"] ?? json["text"])
            if !delta.isEmpty { onEvent(.reasoningDelta(delta)) }
        case "tool.start", "tool.complete", "tool.progress":
            let id = JSONHelper.str(json["id"] ?? json["tool_call_id"]).isEmpty
                ? UUID().uuidString : JSONHelper.str(json["id"] ?? json["tool_call_id"])
            let name = JSONHelper.str(json["name"] ?? json["tool_name"])
            let summary = JSONHelper.str(json["summary"] ?? json["message"])
            let status: ToolStatus = type == "tool.complete" ? .completed : .running
            onEvent(.toolUpdate(ToolCallView(id: id, name: name.isEmpty ? "tool" : name, status: status, summary: summary.isEmpty ? nil : summary)))
        case "approval.request":
            let id = JSONHelper.str(json["approval_id"] ?? json["id"])
            if !id.isEmpty {
                onEvent(.approvalRequired(ApprovalRequest(
                    id: id,
                    sessionId: sessionId,
                    runId: JSONHelper.str(json["run_id"]).isEmpty ? nil : JSONHelper.str(json["run_id"]),
                    toolName: JSONHelper.str(json["tool_name"]),
                    command: JSONHelper.str(json["command"] ?? json["preview"])
                )))
            }
        case "error":
            let msg = JSONHelper.str(json["message"] ?? json["error"])
            onEvent(.failed(msg.isEmpty ? "流式响应发生错误" : msg))
        default:
            // Also support OpenAI choices envelope if returned on this endpoint
            if let choices = json["choices"] as? [[String: Any]],
               let delta = choices.first?["delta"] as? [String: Any] {
                let text = JSONHelper.str(delta["content"])
                if !text.isEmpty { onEvent(.textDelta(text)) }
                let reasoning = JSONHelper.str(delta["reasoning_content"])
                if !reasoning.isEmpty { onEvent(.reasoningDelta(reasoning)) }
            }
        }
    }

    private func consumeOpenAISSE(
        bytes: URLSession.AsyncBytes,
        onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void
    ) async throws {
        var parser = SSEParser()
        for try await line in bytes.lines {
            if Task.isCancelled { break }
            if let frame = parser.feedLine(line) {
                if frame.data == "[DONE]" {
                    onEvent(.completed(finalText: nil))
                    return
                }
                guard let data = frame.data.data(using: .utf8),
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
                if let err = json["error"] as? [String: Any] {
                    let msg = JSONHelper.str(err["message"])
                    onEvent(.failed(msg.isEmpty ? "API 返回错误" : msg))
                    return
                }
                if let choices = json["choices"] as? [[String: Any]],
                   let delta = choices.first?["delta"] as? [String: Any] {
                    let content = JSONHelper.str(delta["content"])
                    if !content.isEmpty { onEvent(.textDelta(content)) }
                    let reasoning = JSONHelper.str(delta["reasoning_content"] ?? delta["reasoning"])
                    if !reasoning.isEmpty { onEvent(.reasoningDelta(reasoning)) }
                }
            }
        }
        onEvent(.completed(finalText: nil))
    }
}
