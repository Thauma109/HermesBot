import CryptoKit
import Foundation
import Security

public struct DashboardAccess: Sendable {
    public let token: String
    public let expiresAt: Date

    public init(token: String, expiresAt: Date) {
        self.token = token
        self.expiresAt = expiresAt
    }

    public var isNearExpiry: Bool {
        expiresAt.timeIntervalSinceNow < 60
    }
}

public struct DashboardLoginResult: Sendable {
    public let baseURL: String
    public let credential: DashboardCredential
    public let access: DashboardAccess
    public let user: String

    public init(baseURL: String, credential: DashboardCredential, access: DashboardAccess, user: String) {
        self.baseURL = baseURL
        self.credential = credential
        self.access = access
        self.user = user
    }
}

// MARK: - JSON Extraction Helpers

internal enum JSONHelper {
    static func dict(_ value: Any?) -> [String: Any] {
        value as? [String: Any] ?? [:]
    }

    static func array(_ value: Any?) -> [Any] {
        value as? [Any] ?? []
    }

    static func str(_ value: Any?) -> String {
        if let s = value as? String { return s }
        if let n = value as? NSNumber { return n.stringValue }
        return ""
    }

    static func int(_ value: Any?) -> Int? {
        if let i = value as? Int { return i }
        if let n = value as? NSNumber { return n.intValue }
        if let s = value as? String { return Int(s) }
        return nil
    }

    static func double(_ value: Any?) -> Double? {
        if let d = value as? Double { return d }
        if let n = value as? NSNumber { return n.doubleValue }
        if let s = value as? String { return Double(s) }
        return nil
    }

    static func bool(_ value: Any?) -> Bool? {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber { return n.boolValue }
        return nil
    }

    static func date(_ value: Any?) -> Date? {
        if let d = double(value), d > 0 {
            return d > 10_000_000_000 ? Date(timeIntervalSince1970: d / 1000.0) : Date(timeIntervalSince1970: d)
        }
        if let s = value as? String, !s.isEmpty {
            let iso = ISO8601DateFormatter()
            iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let parsed = iso.date(from: s) { return parsed }
            let isoBasic = ISO8601DateFormatter()
            if let parsed = isoBasic.date(from: s) { return parsed }
        }
        return nil
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func randomBase64URL(byteCount: Int = 32) -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        _ = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        return base64URL(Data(bytes))
    }
}

// MARK: - JSON-RPC 2.0 WebSocket Connection

public actor DashboardSocket {
    private let baseURL: String
    private let wsTask: URLSessionWebSocketTask
    private let session: URLSession
    private var nextId: Int = 0
    private var ended: Bool = false
    private var pending: [Int: CheckedContinuation<[String: Any], Error>] = [:]
    private var frameListeners: [UUID: AsyncStream<[String: Any]>.Continuation] = [:]
    private var receiveLoopTask: Task<Void, Never>?
    private var pingLoopTask: Task<Void, Never>?

    private init(baseURL: String, session: URLSession, wsTask: URLSessionWebSocketTask) {
        self.baseURL = baseURL
        self.session = session
        self.wsTask = wsTask
    }

    public static func connect(baseURL: String, token: String, proxy: ProxyConfig = ProxyConfig()) async throws -> DashboardSocket {
        let verified = try HermesValidation.normalizeDashboardURL(baseURL)
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
        defer { session.invalidateAndCancel() }
        var req = URLRequest(url: URL(string: "\(verified)/api/auth/ws-ticket")!)
        req.httpMethod = "POST"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.httpBody = Data("{}".utf8)

        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 || status == 403 {
            throw HermesError(message: "Hermes 验证失败或登录已过期，请重新登录", statusCode: status, isAuthExpired: true)
        }
        guard (200..<300).contains(status),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw HermesError(message: "无法获取 Hermes Dashboard WebSocket 票据 (HTTP \(status))", statusCode: status)
        }
        let ticket = JSONHelper.str(json["ticket"])
        guard !ticket.isEmpty, ticket.count <= 4096 else {
            throw HermesError(message: "Hermes Dashboard 未返回有效 WebSocket 票据")
        }

        guard var comps = URLComponents(string: "\(verified)/api/ws") else {
            throw HermesError(message: "无效的 WebSocket 地址")
        }
        comps.scheme = (comps.scheme == "http") ? "ws" : "wss"
        comps.queryItems = [URLQueryItem(name: "ticket", value: ticket)]
        guard let wsURL = comps.url else {
            throw HermesError(message: "无法构建 WebSocket 地址")
        }

        let wsSession = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 30)
        let wsTask = wsSession.webSocketTask(with: wsURL)
        wsTask.maximumMessageSize = 16 * 1024 * 1024
        wsTask.resume()

        let socket = DashboardSocket(baseURL: verified, session: wsSession, wsTask: wsTask)
        await socket.startLoops()
        return socket
    }

    private func startLoops() {
        receiveLoopTask = Task { [weak self] in
            while let self {
                guard await !self.isEnded else { break }
                do {
                    let message = try await self.wsTask.receive()
                    switch message {
                    case .string(let text):
                        await self.handleIncomingText(text)
                    case .data(let data):
                        if let text = String(data: data, encoding: .utf8) {
                            await self.handleIncomingText(text)
                        }
                    @unknown default:
                        break
                    }
                } catch {
                    await self.finish(error: HermesError(message: "Hermes Dashboard 连接已中断"))
                    break
                }
            }
        }

        pingLoopTask = Task { [weak self] in
            while let self {
                try? await Task.sleep(nanoseconds: 25_000_000_000)
                guard await !self.isEnded else { break }
                await self.sendPing()
            }
        }
    }

    public var isEnded: Bool { ended }

    private func sendPing() {
        wsTask.sendPing { [weak self] error in
            if error != nil {
                Task { await self?.finish(error: HermesError(message: "Hermes Dashboard 心跳超时")) }
            }
        }
    }

    private func handleIncomingText(_ text: String) {
        guard let data = text.data(using: .utf8),
              let packet = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }

        // Handle JSON-RPC response to our outgoing call
        if let id = JSONHelper.int(packet["id"]), packet["method"] == nil,
           let continuation = pending.removeValue(forKey: id) {
            if let errObj = packet["error"] as? [String: Any] {
                let code = JSONHelper.int(errObj["code"]) ?? 0
                let msg = JSONHelper.str(errObj["message"])
                let expired = code == 401 || msg.lowercased().contains("token_expired")
                continuation.resume(throwing: HermesError(
                    message: msg.isEmpty ? "Hermes Dashboard 请求失败" : msg,
                    statusCode: code,
                    isAuthExpired: expired
                ))
            } else {
                continuation.resume(returning: JSONHelper.dict(packet["result"]))
            }
            return
        }

        // Broadcast server push notification/event frame
        for continuation in frameListeners.values {
            continuation.yield(packet)
        }
    }

    public func events() -> (id: UUID, stream: AsyncStream<[String: Any]>) {
        let id = UUID()
        let stream = AsyncStream<[String: Any]> { continuation in
            frameListeners[id] = continuation
            continuation.onTermination = { [weak self] _ in
                Task { await self?.removeListener(id) }
            }
        }
        return (id, stream)
    }

    public func removeListener(_ id: UUID) {
        frameListeners.removeValue(forKey: id)?.finish()
    }

    public func call(method: String, params: [String: Any] = [:], timeoutSeconds: TimeInterval = 30) async throws -> [String: Any] {
        guard !ended else {
            throw HermesError(message: "Hermes Dashboard 会话连接已关闭")
        }
        nextId += 1
        let reqId = nextId
        let payload: [String: Any] = [
            "jsonrpc": "2.0",
            "id": reqId,
            "method": method,
            "params": params
        ]
        let data = try JSONSerialization.data(withJSONObject: payload)
        guard let text = String(data: data, encoding: .utf8) else {
            throw HermesError(message: "无法编码 JSON-RPC 请求")
        }

        return try await withCheckedThrowingContinuation { continuation in
            pending[reqId] = continuation
            wsTask.send(.string(text)) { [weak self] error in
                if let error {
                    Task {
                        await self?.failPending(id: reqId, error: HermesError(message: "发送失败: \(error.localizedDescription)"))
                    }
                }
            }
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000))
                await self?.failPending(id: reqId, error: HermesError(message: "Hermes Dashboard 请求超时", statusCode: 408, code: "ws-timeout"))
            }
        }
    }

    private func failPending(id: Int, error: Error) {
        if let continuation = pending.removeValue(forKey: id) {
            continuation.resume(throwing: error)
        }
    }

    public func close() {
        finish(error: HermesError(message: "Hermes Dashboard 连接已关闭"))
    }

    private func finish(error: Error) {
        guard !ended else { return }
        ended = true
        receiveLoopTask?.cancel()
        pingLoopTask?.cancel()
        wsTask.cancel(with: .goingAway, reason: nil)
        session.invalidateAndCancel()

        let remaining = pending.values
        pending.removeAll()
        for cont in remaining {
            cont.resume(throwing: error)
        }
        for cont in frameListeners.values {
            cont.finish()
        }
        frameListeners.removeAll()
    }
}

// MARK: - Hermes Dashboard High-Level Client

public actor HermesDashboardClient {
    private static let callbackURI = "http://127.0.0.1/hermes-bot-dashboard-login"

    private struct SocketEntry {
        let socket: DashboardSocket
        let proxy: ProxyConfig
    }

    private var accessCache: [String: DashboardAccess] = [:]
    private var sockets: [String: SocketEntry] = [:]

    public init() {}

    /// Mirrors `loginDashboard` in `src/main/hermes/hermesDashboard.ts` (PKCE S256 password login).
    public func login(
        baseURL rawBaseURL: String,
        username: String,
        password: String,
        profile: String = "",
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> DashboardLoginResult {
        let base = try HermesValidation.normalizeDashboardURL(rawBaseURL)
        guard !username.isEmpty, !password.isEmpty, username.count <= 1024, password.count <= 4096 else {
            throw HermesError(message: "请输入有效的 Hermes 用户名和密码")
        }
        if !profile.isEmpty && !HermesValidation.isValidProfileName(profile) {
            throw HermesError(message: "Hermes Profile 名称无效")
        }

        let noRedirect = NoRedirectDelegate()
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20, delegate: noRedirect)
        defer { session.invalidateAndCancel() }

        // 1. Discover password auth provider
        let providersJSON = try await jsonRequest(session: session, url: "\(base)/api/auth/providers", method: "GET")
        let providers = JSONHelper.array(providersJSON["providers"]).map(JSONHelper.dict).filter {
            JSONHelper.bool($0["supports_password"]) == true && !JSONHelper.str($0["name"]).isEmpty
        }
        let preferred = providers.first {
            let name = JSONHelper.str($0["name"])
            return name == "password" || name == "basic"
        } ?? (providers.count == 1 ? providers.first : nil)
        let provider = JSONHelper.str(preferred?["name"])
        guard !provider.isEmpty else {
            throw HermesError(message: "该服务器没有可用的 Hermes Dashboard 密码登录方式")
        }

        // 2. Start PKCE flow (capture Set-Cookie without following redirect)
        let verifier = JSONHelper.randomBase64URL(byteCount: 32)
        let state = JSONHelper.randomBase64URL(byteCount: 32)
        let challenge = JSONHelper.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))

        var authComps = URLComponents(string: "\(base)/auth/native/authorize")!
        authComps.queryItems = [
            URLQueryItem(name: "provider", value: provider),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "redirect_uri", value: Self.callbackURI),
            URLQueryItem(name: "state", value: state)
        ]
        let authURL = authComps.url!
        let (_, authResp) = try await session.data(from: authURL)
        guard let httpResp = authResp as? HTTPURLResponse else {
            throw HermesError(message: "Hermes Dashboard 登录响应无效")
        }
        let pkceCookie = Self.extractPKCECookie(from: httpResp, url: authURL)
        guard httpResp.statusCode == 302, let pkceCookie else {
            throw HermesError(message: "该 Hermes Dashboard 不支持原生密码登录 (HTTP \(httpResp.statusCode))", statusCode: httpResp.statusCode)
        }

        // 3. Submit username & password with PKCE cookie
        let loginJSON = try await jsonRequest(
            session: session,
            url: "\(base)/auth/password-login",
            method: "POST",
            headers: ["Cookie": pkceCookie],
            body: ["provider": provider, "username": username, "password": password]
        )
        let nextStr = JSONHelper.str(loginJSON["next"])
        guard let nextURL = URLComponents(string: nextStr),
              "\(nextURL.scheme ?? "")://\(nextURL.host ?? "")\(nextURL.path)" == Self.callbackURI,
              let returnedState = nextURL.queryItems?.first(where: { $0.name == "state" })?.value,
              returnedState == state,
              let code = nextURL.queryItems?.first(where: { $0.name == "code" })?.value, !code.isEmpty else {
            throw HermesError(message: "Hermes 登录响应校验失败")
        }

        // 4. Exchange authorization code for access + refresh token
        let tokenJSON = try await jsonRequest(
            session: session,
            url: "\(base)/auth/native/token",
            method: "POST",
            body: ["code": code, "code_verifier": verifier]
        )
        let (access, refreshToken) = try parseTokenResponse(tokenJSON)
        let credential = DashboardCredential(provider: provider, refreshToken: refreshToken, profile: profile, user: username)
        return DashboardLoginResult(baseURL: base, credential: credential, access: access, user: username)
    }

    public func refresh(
        baseURL rawBaseURL: String,
        credential: DashboardCredential,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> (credential: DashboardCredential, access: DashboardAccess) {
        let base = try HermesValidation.normalizeDashboardURL(rawBaseURL)
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
        defer { session.invalidateAndCancel() }
        let tokenJSON = try await jsonRequest(
            session: session,
            url: "\(base)/auth/native/refresh",
            method: "POST",
            body: ["refresh_token": credential.refreshToken, "provider": credential.provider]
        )
        let (access, nextRefresh) = try parseTokenResponse(tokenJSON)
        var updated = credential
        updated.refreshToken = nextRefresh
        return (updated, access)
    }

    public func setAccess(_ access: DashboardAccess, for accountId: String) {
        accessCache[accountId] = access
    }

    public func clearAccount(_ accountId: String) async {
        accessCache.removeValue(forKey: accountId)
        if let entry = sockets.removeValue(forKey: accountId) {
            await entry.socket.close()
        }
    }

    public func validAccessToken(
        accountId: String,
        baseURL: String,
        proxy: ProxyConfig = ProxyConfig(),
        keychain: KeychainStore = .shared
    ) async throws -> String {
        if let cached = accessCache[accountId], !cached.isNearExpiry {
            return cached.token
        }
        guard let stored = try keychain.loadDashboardCredential(for: accountId) else {
            throw HermesError(message: "未找到已保存的 Dashboard 登录凭据，请重新登录", statusCode: 401, isAuthExpired: true)
        }
        let refreshed = try await refresh(baseURL: baseURL, credential: stored, proxy: proxy)
        try keychain.saveDashboardCredential(refreshed.credential, for: accountId)
        accessCache[accountId] = refreshed.access
        return refreshed.access.token
    }

    public func socket(
        accountId: String,
        baseURL: String,
        proxy: ProxyConfig = ProxyConfig(),
        keychain: KeychainStore = .shared
    ) async throws -> DashboardSocket {
        if let existing = sockets[accountId] {
            if existing.proxy == proxy, await !existing.socket.isEnded {
                return existing.socket
            }
            sockets.removeValue(forKey: accountId)
            await existing.socket.close()
        }
        let token = try await validAccessToken(accountId: accountId, baseURL: baseURL, proxy: proxy, keychain: keychain)
        let fresh = try await DashboardSocket.connect(baseURL: baseURL, token: token, proxy: proxy)
        sockets[accountId] = SocketEntry(socket: fresh, proxy: proxy)
        return fresh
    }

    // MARK: - Profile & Session Operations

    public func listProfiles(
        accountId: String,
        baseURL: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [BotProfile] {
        let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
        let res = try await sock.call(method: "profiles.list", params: ["include_sessions": false])
        let rawList = JSONHelper.array(res["profiles"]).map(JSONHelper.dict)
        let groupName = URL(string: baseURL)?.host ?? "Hermes"

        return rawList.compactMap { row -> BotProfile? in
            let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard HermesValidation.isValidProfileName(name) else { return nil }
            let uiMeta = JSONHelper.dict(row["ui_meta"])
            let desktopMeta = JSONHelper.dict(uiMeta["hermes-bots"])
            let titleCandidates = [
                JSONHelper.str(desktopMeta["title"]),
                JSONHelper.str(row["bot_title"]),
                JSONHelper.str(row["title"]),
                JSONHelper.str(row["display_name"])
            ].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
            let title = titleCandidates ?? (name == "default" ? "Hermes" : name)
            let shape = JSONHelper.str(desktopMeta["shape"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedShape = shape.isEmpty ? Self.defaultShape(for: name) : shape
            let resolvedColor = Self.defaultColor(for: name)

            return BotProfile(
                id: "\(accountId)::\(name)",
                accountId: accountId,
                profileName: name,
                title: title,
                groupName: groupName,
                model: JSONHelper.str(row["model"]).isEmpty ? nil : JSONHelper.str(row["model"]),
                provider: JSONHelper.str(row["provider"]).isEmpty ? nil : JSONHelper.str(row["provider"]),
                avatar: BotAvatarConfig(shape: resolvedShape, color: resolvedColor, eyes: .auto)
            )
        }
    }

    public func listSessions(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [SessionSummary] {
        do {
            let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
            let res = try await sock.call(method: "session.list", params: [
                "profile": profile,
                "limit": 40,
                "scope": "stored"
            ])
            let items = JSONHelper.array(res["sessions"] ?? res["items"] ?? res["data"]).map(JSONHelper.dict)
            return parseSessions(items)
        } catch {
            // REST fallback `/api/sessions?profile=...`
            let token = try await validAccessToken(accountId: accountId, baseURL: baseURL, proxy: proxy)
            let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
            defer { session.invalidateAndCancel() }
            let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
            let res = try await jsonRequest(
                session: session,
                url: "\(baseURL)/api/sessions?profile=\(encodedProfile)&limit=40",
                method: "GET",
                headers: ["Authorization": "Bearer \(token)"]
            )
            let items = JSONHelper.array(res["sessions"] ?? res["items"] ?? res["data"]).map(JSONHelper.dict)
            return parseSessions(items)
        }
    }

    public func getSessionMessages(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [ChatMessage] {
        let token = try await validAccessToken(accountId: accountId, baseURL: baseURL, proxy: proxy)
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 25)
        defer { session.invalidateAndCancel() }
        let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
        let res = try await jsonRequest(
            session: session,
            url: "\(baseURL)/api/sessions/\(encodedId)/messages?profile=\(encodedProfile)&limit=50",
            method: "GET",
            headers: ["Authorization": "Bearer \(token)"]
        )
        let rawMessages = JSONHelper.array(res["messages"] ?? res["items"] ?? res["data"]).map(JSONHelper.dict)
        return rawMessages.compactMap { row in
            let roleRaw = JSONHelper.str(row["role"]).lowercased()
            let role: MessageRole
            switch roleRaw {
            case "user": role = .user
            case "assistant": role = .assistant
            default: return nil
            }
            let text = Self.extractMessageText(row["content"] ?? row["text"])
            let reasoning = JSONHelper.str(row["reasoning"] ?? row["thinking"]).isEmpty
                ? nil : JSONHelper.str(row["reasoning"] ?? row["thinking"])
            let id = JSONHelper.str(row["id"] ?? row["message_id"]).isEmpty
                ? UUID().uuidString.lowercased() : JSONHelper.str(row["id"] ?? row["message_id"])
            let date = JSONHelper.date(row["created_at"] ?? row["timestamp"]) ?? Date()
            return ChatMessage(id: id, role: role, text: text, reasoning: reasoning, createdAt: date, delivery: .sent)
        }
    }

    public func deleteSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        do {
            let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
            _ = try await sock.call(method: "session.delete", params: ["profile": profile, "session_id": sessionId])
        } catch {
            let token = try await validAccessToken(accountId: accountId, baseURL: baseURL, proxy: proxy)
            let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
            defer { session.invalidateAndCancel() }
            let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
            let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
            _ = try await jsonRequest(
                session: session,
                url: "\(baseURL)/api/sessions/\(encodedId)?profile=\(encodedProfile)",
                method: "DELETE",
                headers: ["Authorization": "Bearer \(token)"]
            )
        }
    }

    public func steerMessage(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        text: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
        _ = try await sock.call(method: "session.redirect", params: [
            "profile": profile,
            "session_id": sessionId,
            "text": text
        ])
    }

    public func interruptSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
        _ = try await sock.call(method: "session.interrupt", params: [
            "profile": profile,
            "session_id": sessionId
        ])
    }

    public func decideApproval(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        approvalId: String,
        decision: ApprovalDecision,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
        _ = try await sock.call(method: "approval.respond", params: [
            "profile": profile,
            "session_id": sessionId,
            "request_id": approvalId,
            "choice": decision.hermesChoice
        ])
    }

    public func decideClarify(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        clarifyId: String,
        answer: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
        _ = try await sock.call(method: "clarify.respond", params: [
            "profile": profile,
            "session_id": sessionId,
            "request_id": clarifyId,
            "answer": answer
        ])
    }

    /// Streams a chat turn over the Dashboard WebSocket (`session.resume`/`session.create` + `prompt.submit`).
    public func streamTurn(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String?,
        text: String,
        attachments: [AttachmentItem],
        proxy: ProxyConfig = ProxyConfig(),
        onEvent: @escaping @Sendable (GatewayStreamEvent) -> Void
    ) async throws {
        let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
        let scope: [String: Any] = ["profile": profile]

        // 1. Resume existing session or create a new runtime session
        let runtimeSessionId: String
        if let existing = sessionId, !existing.isEmpty, !existing.hasPrefix("draft-") {
            let resumed = try await sock.call(method: "session.resume", params: [
                "profile": profile,
                "session_id": existing,
                "omit_messages": true
            ])
            runtimeSessionId = JSONHelper.str(resumed["session_id"]).isEmpty ? existing : JSONHelper.str(resumed["session_id"])
        } else {
            let created = try await sock.call(method: "session.create", params: [
                "profile": profile,
                "title": "Bot Chat"
            ])
            let sid = JSONHelper.str(created["session_id"])
            guard !sid.isEmpty else {
                throw HermesError(message: "网关未返回有效的会话 ID")
            }
            runtimeSessionId = sid
        }
        onEvent(.sessionResolved(sessionId: runtimeSessionId))

        // 2. Attach images/files if present
        for item in attachments {
            if let b64 = item.base64Data {
                let dataURL = "data:\(item.mimeType);base64,\(b64)"
                if item.isImage {
                    _ = try? await sock.call(method: "image.attach_bytes", params: [
                        "profile": profile,
                        "session_id": runtimeSessionId,
                        "name": item.name,
                        "data_url": dataURL
                    ])
                } else {
                    _ = try? await sock.call(method: "file.attach", params: [
                        "profile": profile,
                        "session_id": runtimeSessionId,
                        "name": item.name,
                        "data_url": dataURL
                    ])
                }
            }
        }

        // 3. Subscribe to frames BEFORE calling `prompt.submit`
        let (listenerId, stream) = await sock.events()
        defer { Task { await sock.removeListener(listenerId) } }

        var submitParams = scope
        submitParams["session_id"] = runtimeSessionId
        submitParams["text"] = text
        submitParams["queued"] = true

        _ = try await sock.call(method: "prompt.submit", params: submitParams)

        // 4. Consume turn events until `message.complete`, `error`, or Task cancellation
        for await packet in stream {
            if Task.isCancelled { break }
            let eventType = JSONHelper.str(packet["event"] ?? packet["method"])
            let data = JSONHelper.dict(packet["data"] ?? packet["params"])
            let frameSession = JSONHelper.str(data["session_id"])
            if !frameSession.isEmpty && frameSession != runtimeSessionId {
                continue
            }

            switch eventType {
            case "message.delta":
                let delta = JSONHelper.str(data["delta"] ?? data["text"] ?? data["content"])
                if !delta.isEmpty { onEvent(.textDelta(delta)) }
            case "message.interim":
                let full = JSONHelper.str(data["text"] ?? data["content"])
                if !full.isEmpty { onEvent(.textReplace(full)) }
            case "reasoning.delta", "thinking.delta":
                let delta = JSONHelper.str(data["delta"] ?? data["text"])
                if !delta.isEmpty { onEvent(.reasoningDelta(delta)) }
            case "tool.start", "tool.progress", "tool.complete":
                let tid = JSONHelper.str(data["tool_call_id"] ?? data["id"]).isEmpty
                    ? UUID().uuidString : JSONHelper.str(data["tool_call_id"] ?? data["id"])
                let tname = JSONHelper.str(data["tool_name"] ?? data["name"])
                let summary = JSONHelper.str(data["summary"] ?? data["message"])
                let status: ToolStatus = eventType == "tool.complete"
                    ? (JSONHelper.bool(data["is_error"]) == true ? .errored : .completed)
                    : .running
                onEvent(.toolUpdate(ToolCallView(
                    id: tid,
                    name: tname.isEmpty ? "tool" : tname,
                    status: status,
                    summary: summary.isEmpty ? nil : summary
                )))
            case "status.update":
                let code = JSONHelper.str(data["status"] ?? data["code"])
                let statusText = JSONHelper.str(data["message"] ?? data["text"])
                onEvent(.activity(code: code.isEmpty ? "working" : code, text: statusText.isEmpty ? nil : statusText))
            case "approval.request":
                let reqId = JSONHelper.str(data["request_id"] ?? data["id"])
                if !reqId.isEmpty {
                    let tool = JSONHelper.str(data["tool_name"] ?? data["tool"])
                    let cmd = JSONHelper.str(data["command"] ?? data["preview"] ?? data["arguments"])
                    let desc = JSONHelper.str(data["description"])
                    let risk = JSONHelper.str(data["risk_level"])
                    onEvent(.approvalRequired(ApprovalRequest(
                        id: reqId,
                        sessionId: runtimeSessionId,
                        toolName: tool.isEmpty ? "shell" : tool,
                        command: cmd,
                        description: desc.isEmpty ? nil : desc,
                        riskLevel: risk.isEmpty ? nil : risk
                    )))
                }
            case "approval.settled", "approval.cancelled":
                let reqId = JSONHelper.str(data["request_id"] ?? data["id"])
                if !reqId.isEmpty { onEvent(.approvalSettled(id: reqId)) }
            case "clarify.request":
                let reqId = JSONHelper.str(data["request_id"] ?? data["id"])
                if !reqId.isEmpty {
                    let q = JSONHelper.str(data["question"] ?? data["prompt"])
                    let opts = JSONHelper.array(data["options"]).map { JSONHelper.str($0) }.filter { !$0.isEmpty }
                    onEvent(.clarifyRequired(ClarifyRequest(
                        id: reqId,
                        sessionId: runtimeSessionId,
                        question: q,
                        options: opts
                    )))
                }
            case "clarify.settled":
                let reqId = JSONHelper.str(data["request_id"] ?? data["id"])
                if !reqId.isEmpty { onEvent(.clarifySettled(id: reqId)) }
            case "session.title":
                let title = JSONHelper.str(data["title"])
                if !title.isEmpty { onEvent(.sessionTitle(title)) }
            case "session.usage", "session.info":
                let used = JSONHelper.int(data["context_tokens"] ?? data["used"])
                let limit = JSONHelper.int(data["context_limit"] ?? data["limit"])
                let usage = (used != nil && limit != nil) ? ContextUsage(used: used!, limit: limit!) : nil
                let model = JSONHelper.str(data["model"])
                let cwd = JSONHelper.str(data["cwd"])
                let tps = JSONHelper.double(data["tokens_per_second"])
                onEvent(.sessionDetails(SessionDetails(
                    usage: usage,
                    title: JSONHelper.str(data["title"]).isEmpty ? nil : JSONHelper.str(data["title"]),
                    cwd: cwd.isEmpty ? nil : cwd,
                    model: model.isEmpty ? nil : model,
                    tokensPerSecond: tps
                )))
            case "message.complete":
                let finalText = JSONHelper.str(data["text"] ?? data["content"])
                onEvent(.completed(finalText: finalText.isEmpty ? nil : finalText))
                return
            case "error":
                let msg = JSONHelper.str(data["message"] ?? data["error"])
                onEvent(.failed(msg.isEmpty ? "网关返回未知错误" : msg))
                return
            default:
                break
            }
        }
    }

    // MARK: - Helpers

    private func jsonRequest(
        session: URLSession,
        url urlString: String,
        method: String,
        headers: [String: String] = [:],
        body: [String: Any]? = nil
    ) async throws -> [String: Any] {
        guard let url = URL(string: urlString) else {
            throw HermesError(message: "请求地址无效")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if status == 401 || status == 403 {
            let msg = JSONHelper.str(parsed["detail"] ?? parsed["error"] ?? parsed["message"])
            throw HermesError(
                message: msg.isEmpty ? "Hermes 验证失败或登录已过期，请重新登录" : msg,
                statusCode: status,
                isAuthExpired: true
            )
        }
        guard (200..<300).contains(status) else {
            let msg = JSONHelper.str(parsed["detail"] ?? parsed["error"] ?? parsed["message"])
            throw HermesError(message: msg.isEmpty ? "Hermes Dashboard 请求失败 (HTTP \(status))" : msg, statusCode: status)
        }
        return parsed
    }

    private func parseTokenResponse(_ json: [String: Any]) throws -> (DashboardAccess, String) {
        let token = JSONHelper.str(json["access_token"])
        let refreshToken = JSONHelper.str(json["refresh_token"])
        let expiresAtSec = JSONHelper.double(json["expires_at"]) ?? 0
        let expiresAt = Date(timeIntervalSince1970: expiresAtSec)
        guard !token.isEmpty, !refreshToken.isEmpty, expiresAt > Date() else {
            throw HermesError(message: "Hermes Dashboard 未返回可续期的有效会话")
        }
        return (DashboardAccess(token: token, expiresAt: expiresAt), refreshToken)
    }

    internal static func extractPKCECookie(from response: HTTPURLResponse, url: URL) -> String? {
        var stringHeaders: [String: String] = [:]
        for (key, value) in response.allHeaderFields {
            stringHeaders[String(describing: key)] = String(describing: value)
        }
        let parsedCookies = HTTPCookie.cookies(withResponseHeaderFields: stringHeaders, for: url)
        if let pkce = parsedCookies.first(where: { $0.name.contains("hermes_session_pkce") && !$0.value.isEmpty }) {
            return "\(pkce.name)=\(pkce.value)"
        }
        // Fallback for non-standard Set-Cookie formatting
        for (key, value) in stringHeaders where key.lowercased() == "set-cookie" {
            for segment in value.components(separatedBy: ",") {
                let pair = segment.components(separatedBy: ";").first?.trimmingCharacters(in: .whitespaces) ?? ""
                if pair.contains("hermes_session_pkce") && pair.contains("=") {
                    return pair
                }
            }
        }
        return nil
    }

    private func parseSessions(_ items: [[String: Any]]) -> [SessionSummary] {
        items.compactMap { row in
            let id = JSONHelper.str(row["id"] ?? row["session_id"])
            guard !id.isEmpty else { return nil }
            let title = JSONHelper.str(row["title"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let updatedAt = JSONHelper.date(row["updated_at"] ?? row["last_activity_at"] ?? row["created_at"]) ?? Date()
            return SessionSummary(
                id: id,
                title: title.isEmpty ? "Bot Chat" : title,
                model: JSONHelper.str(row["model"]).isEmpty ? nil : JSONHelper.str(row["model"]),
                updatedAt: updatedAt,
                messageCount: JSONHelper.int(row["message_count"]),
                pinned: JSONHelper.bool(row["pinned"]) ?? false
            )
        }
    }

    private static func extractMessageText(_ raw: Any?) -> String {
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

    private static func defaultShape(for seed: String) -> String {
        if seed == "default" { return "squircle" }
        let pool = ["blob", "squircle", "cloud", "cat", "star", "gem", "capsule", "flower", "fox", "ghost"]
        var hash: UInt32 = 0
        for scalar in seed.unicodeScalars {
            hash = hash &* 31 &+ scalar.value
        }
        return pool[Int(hash) % pool.count]
    }

    private static func defaultColor(for seed: String) -> String {
        if seed == "default" { return "violet" }
        let pool = ["violet", "blue", "cyan", "green", "orange", "magenta", "red", "yellow", "brown", "gray"]
        var hash: UInt32 = 0
        for scalar in seed.unicodeScalars {
            hash = hash &* 31 &+ scalar.value
        }
        return pool[Int(hash) % pool.count]
    }
}
