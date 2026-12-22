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
        if let d = double(value), d.isFinite, d > 0 {
            return d > 10_000_000_000 ? Date(timeIntervalSince1970: d / 1000.0) : Date(timeIntervalSince1970: d)
        }
        if let raw = value as? String {
            let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !s.isEmpty else { return nil }
            if let num = Double(s), num.isFinite, num > 0 {
                return num > 10_000_000_000 ? Date(timeIntervalSince1970: num / 1000.0) : Date(timeIntervalSince1970: num)
            }
            let iso = ISO8601DateFormatter()
            iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let parsed = iso.date(from: s) { return parsed }
            let isoBasic = ISO8601DateFormatter()
            isoBasic.formatOptions = [.withInternetDateTime]
            if let parsed = isoBasic.date(from: s) { return parsed }
            // Handle SQLite UTC ("YYYY-MM-DD HH:MM:SS[.ffffff]") and timezone-less Python ISO ("YYYY-MM-DDTHH:MM:SS[.ffffff]")
            let normalized = s.contains(" ") && !s.contains("T") ? s.replacingOccurrences(of: " ", with: "T") : s
            let hasZone = normalized.hasSuffix("Z") || normalized.hasSuffix("z") ||
                normalized.range(of: #"[+-]\d{2}:?\d{2}$"#, options: .regularExpression) != nil
            if !hasZone {
                let withZ = normalized + "Z"
                if let parsed = iso.date(from: withZ) { return parsed }
                if let parsed = isoBasic.date(from: withZ) { return parsed }
            }
            let fallbackFormats = [
                "yyyy-MM-dd'T'HH:mm:ss.SSSSSSZZZZZ",
                "yyyy-MM-dd'T'HH:mm:ss.SSSZZZZZ",
                "yyyy-MM-dd'T'HH:mm:ss.SSSSSS",
                "yyyy-MM-dd'T'HH:mm:ss.SSS",
                "yyyy-MM-dd'T'HH:mm:ss"
            ]
            let df = DateFormatter()
            df.locale = Locale(identifier: "en_US_POSIX")
            df.timeZone = TimeZone(secondsFromGMT: 0)
            for fmt in fallbackFormats {
                df.dateFormat = fmt
                if let parsed = df.date(from: normalized) { return parsed }
            }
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
                let status = JSONHelper.int(errObj["code"]) ?? 0
                let msg = JSONHelper.str(errObj["message"])
                let dataObj = JSONHelper.dict(errObj["data"])
                let strCode = JSONHelper.str(dataObj["code"] ?? errObj["code_name"] ?? errObj["error_code"])
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let detailStr = JSONHelper.str(dataObj["detail"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let rev = JSONHelper.int(dataObj["revision"] ?? dataObj["runtime_revision"])
                let gen = JSONHelper.int(dataObj["execution_generation"] ?? dataObj["runtime_generation"])
                let expired = status == 401
                    || strCode.lowercased() == "token_expired"
                    || msg.lowercased().contains("token_expired")
                continuation.resume(throwing: HermesError(
                    message: msg.isEmpty ? "Hermes Dashboard 请求失败" : msg,
                    statusCode: status,
                    code: strCode.isEmpty ? nil : strCode,
                    isAuthExpired: expired,
                    detail: detailStr.isEmpty ? nil : detailStr,
                    revision: rev,
                    executionGeneration: gen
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

public actor HermesDashboardClient: DashboardGatewayProtocol {
    public typealias RefreshExecutor = @Sendable (String, DashboardCredential, ProxyConfig) async throws -> (credential: DashboardCredential, access: DashboardAccess)

    private static let callbackURI = "http://127.0.0.1/hermes-bot-dashboard-login"

    private struct SocketEntry {
        let socket: DashboardSocket
        let proxy: ProxyConfig
    }

    private var accessCache: [String: DashboardAccess] = [:]
    private var inFlightRefreshes: [String: Task<DashboardAccess, Error>] = [:]
    private var sockets: [String: SocketEntry] = [:]
    private let keychain: KeychainStore
    private let customRefreshExecutor: RefreshExecutor?

    public init(
        keychain: KeychainStore = .shared,
        refreshExecutor: RefreshExecutor? = nil
    ) {
        self.keychain = keychain
        self.customRefreshExecutor = refreshExecutor
    }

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
        inFlightRefreshes.removeValue(forKey: accountId)?.cancel()
        if let entry = sockets.removeValue(forKey: accountId) {
            await entry.socket.close()
        }
    }

    /// Returns a valid access token. When `failedToken` is supplied (e.g., after an HTTP 401 or WS
    /// `token_expired`), forces a single deduplicated refresh for that account if no sibling call has
    /// already replaced the failed token, mirroring `hermesDashboardCore.ts`.
    public func validAccessToken(
        accountId: String,
        baseURL: String,
        proxy: ProxyConfig = ProxyConfig(),
        failedToken: String? = nil,
        keychain overrideKeychain: KeychainStore? = nil
    ) async throws -> String {
        let store = overrideKeychain ?? self.keychain
        if let cached = accessCache[accountId], !cached.isNearExpiry {
            if failedToken == nil || cached.token != failedToken {
                return cached.token
            }
        }
        if let inFlight = inFlightRefreshes[accountId] {
            let refreshed = try await inFlight.value
            return refreshed.token
        }
        guard let stored = try store.loadDashboardCredential(for: accountId) else {
            throw HermesError(message: "未找到已保存的 Dashboard 登录凭据，请重新登录", statusCode: 401, isAuthExpired: true)
        }
        let executor = self.customRefreshExecutor
        let refreshTask = Task<DashboardAccess, Error> { [self] in
            let refreshed: (credential: DashboardCredential, access: DashboardAccess)
            if let executor {
                refreshed = try await executor(baseURL, stored, proxy)
            } else {
                refreshed = try await self.refresh(baseURL: baseURL, credential: stored, proxy: proxy)
            }
            try store.saveDashboardCredential(refreshed.credential, for: accountId)
            return refreshed.access
        }
        inFlightRefreshes[accountId] = refreshTask
        do {
            let access = try await refreshTask.value
            if inFlightRefreshes[accountId] == refreshTask {
                inFlightRefreshes.removeValue(forKey: accountId)
            }
            accessCache[accountId] = access
            return access.token
        } catch {
            if inFlightRefreshes[accountId] == refreshTask {
                inFlightRefreshes.removeValue(forKey: accountId)
            }
            if let hermesErr = error as? HermesError {
                throw hermesErr
            }
            throw HermesError(message: error.localizedDescription, statusCode: 401, isAuthExpired: true)
        }
    }

    /// Executes an authenticated operation against Dashboard with automatic single-retry refresh on 401.
    public func withFreshAuth<T>(
        accountId: String,
        baseURL: String,
        proxy: ProxyConfig = ProxyConfig(),
        keychain overrideKeychain: KeychainStore? = nil,
        operation: (String) async throws -> T
    ) async throws -> T {
        let firstToken = try await validAccessToken(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            keychain: overrideKeychain
        )
        do {
            return try await operation(firstToken)
        } catch let error as HermesError where error.statusCode == 401 || error.isAuthExpired {
            let nextToken = try await validAccessToken(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                failedToken: firstToken,
                keychain: overrideKeychain
            )
            return try await operation(nextToken)
        }
    }

    public func socket(
        accountId: String,
        baseURL: String,
        proxy: ProxyConfig = ProxyConfig(),
        forceReconnect: Bool = false,
        keychain overrideKeychain: KeychainStore? = nil
    ) async throws -> DashboardSocket {
        if let existing = sockets[accountId] {
            if !forceReconnect, existing.proxy == proxy, await !existing.socket.isEnded {
                return existing.socket
            }
            sockets.removeValue(forKey: accountId)
            await existing.socket.close()
        }
        let fresh = try await withFreshAuth(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            keychain: overrideKeychain
        ) { token in
            try await DashboardSocket.connect(baseURL: baseURL, token: token, proxy: proxy)
        }
        sockets[accountId] = SocketEntry(socket: fresh, proxy: proxy)
        return fresh
    }

    internal func callSocketWithAuthRetry(
        accountId: String,
        baseURL: String,
        proxy: ProxyConfig,
        method: String,
        params: [String: Any] = [:],
        timeoutSeconds: TimeInterval = 30
    ) async throws -> [String: Any] {
        let sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
        do {
            return try await sock.call(method: method, params: params, timeoutSeconds: timeoutSeconds)
        } catch let error as HermesError where error.statusCode == 401 || error.isAuthExpired {
            let staleToken = accessCache[accountId]?.token
            _ = try await validAccessToken(accountId: accountId, baseURL: baseURL, proxy: proxy, failedToken: staleToken)
            let refreshedSock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy, forceReconnect: true)
            return try await refreshedSock.call(method: method, params: params, timeoutSeconds: timeoutSeconds)
        }
    }

    // MARK: - Profile & Session Operations

    public func listProfiles(
        accountId: String,
        baseURL: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [BotProfile] {
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "profiles.list",
            params: ["include_sessions": false]
        )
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
        let safeLimit = 50
        do {
            let baseParams: [String: Any] = [
                "profile": profile,
                "limit": safeLimit,
                "include_hidden": false
            ]
            var storedParams = baseParams
            storedParams["scope"] = "stored"
            let first: [String: Any]
            do {
                first = try await callSocketWithAuthRetry(
                    accountId: accountId,
                    baseURL: baseURL,
                    proxy: proxy,
                    method: "session.list",
                    params: storedParams
                )
            } catch let err as HermesError where Self.isListScopeFallbackError(err) {
                first = try await callSocketWithAuthRetry(
                    accountId: accountId,
                    baseURL: baseURL,
                    proxy: proxy,
                    method: "session.list",
                    params: baseParams
                )
            }

            let rawItems = JSONHelper.array(first["sessions"] ?? first["items"] ?? first["data"]).map(JSONHelper.dict)
            var rows = VisibleSessionRowMapper.mapRows(rawItems)

            // On canonical v1.0.0 gateways, scope='stored' omits currently live sessions; merge scope='live' ahead.
            if JSONHelper.str(first["scope"]) == "stored" {
                var liveParams = baseParams
                liveParams["scope"] = "live"
                if let live = try? await callSocketWithAuthRetry(
                    accountId: accountId,
                    baseURL: baseURL,
                    proxy: proxy,
                    method: "session.list",
                    params: liveParams
                ) {
                    let liveRows = VisibleSessionRowMapper.mapRows(
                        JSONHelper.array(live["sessions"] ?? live["items"] ?? live["data"]).map(JSONHelper.dict)
                    )
                    if !liveRows.isEmpty {
                        var seen: Set<String> = []
                        var merged: [SessionSummary] = []
                        for row in liveRows + rows {
                            guard seen.insert(row.id).inserted else { continue }
                            merged.append(row)
                            if merged.count >= safeLimit { break }
                        }
                        rows = VisibleSessionRowMapper.sortRows(merged)
                    }
                }
            }

            // Canonical "Bot Chat" sessions are marked hidden=true on v1.0.0 gateways,
            // so `include_hidden: false` excludes them. Run the dedicated mainOnly discovery
            // mirroring `listSessions(..., mainOnly = true)` in `hermesDashboardSessionData.ts`.
            if !rows.contains(where: \.isCanonicalBotChat),
               let canonicalMain = await discoverMainSession(
                   accountId: accountId,
                   baseURL: baseURL,
                   profile: profile,
                   proxy: proxy
               ) {
                var seen: Set<String> = [canonicalMain.id]
                var merged: [SessionSummary] = [canonicalMain]
                for row in rows where seen.insert(row.id).inserted {
                    merged.append(row)
                }
                rows = merged
            }
            return rows
        } catch {
            // REST fallback `/api/sessions?profile=...`
            return try await withFreshAuth(accountId: accountId, baseURL: baseURL, proxy: proxy) { token in
                let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
                defer { session.invalidateAndCancel() }
                let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
                let res = try await jsonRequest(
                    session: session,
                    url: "\(baseURL)/api/sessions?profile=\(encodedProfile)&limit=\(safeLimit)&order=recent",
                    method: "GET",
                    headers: ["Authorization": "Bearer \(token)"]
                )
                let items = JSONHelper.array(res["sessions"] ?? res["items"] ?? res["data"]).map(JSONHelper.dict)
                return VisibleSessionRowMapper.mapRows(items)
            }
        }
    }

    /// Discovers the canonical `Bot Chat` main session for a profile, mirroring
    /// `listSessions(..., limit=200, mainOnly=true)` in `src/main/hermes/hermesDashboardSessionData.ts`.
    public func discoverMainSession(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async -> SessionSummary? {
        let baseParams: [String: Any] = [
            "profile": profile,
            "limit": 200,
            "include_hidden": true
        ]
        var storedParams = baseParams
        storedParams["scope"] = "stored"
        let first: [String: Any]
        do {
            first = try await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "session.list",
                params: storedParams
            )
        } catch let err as HermesError where Self.isListScopeFallbackError(err) {
            guard let fallback = try? await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "session.list",
                params: baseParams
            ) else { return nil }
            first = fallback
        } catch {
            return nil
        }

        let rawItems = JSONHelper.array(first["sessions"] ?? first["items"] ?? first["data"]).map(JSONHelper.dict)
        let rows = VisibleSessionRowMapper.mapRows(rawItems)
        if let match = rows.first(where: \.isCanonicalBotChat) {
            return match
        }

        if JSONHelper.str(first["scope"]) == "stored" {
            // On v1.0.0 gateways, scope='stored' omits currently live canonical Bot Chat sessions.
            // Query explicitly by title='Bot Chat', falling back to scope='live' with include_hidden=true.
            do {
                let byTitle = try await callSocketWithAuthRetry(
                    accountId: accountId,
                    baseURL: baseURL,
                    proxy: proxy,
                    method: "session.list",
                    params: ["profile": profile, "title": "Bot Chat"]
                )
                let titledRows = VisibleSessionRowMapper.mapRows(
                    JSONHelper.array(byTitle["sessions"] ?? byTitle["items"] ?? byTitle["data"]).map(JSONHelper.dict)
                )
                if let match = titledRows.first(where: \.isCanonicalBotChat) {
                    return match
                }
            } catch let err as HermesError where Self.isListScopeFallbackError(err) {
                var liveParams = baseParams
                liveParams["scope"] = "live"
                if let live = try? await callSocketWithAuthRetry(
                    accountId: accountId,
                    baseURL: baseURL,
                    proxy: proxy,
                    method: "session.list",
                    params: liveParams
                ) {
                    let liveRows = VisibleSessionRowMapper.mapRows(
                        JSONHelper.array(live["sessions"] ?? live["items"] ?? live["data"]).map(JSONHelper.dict)
                    )
                    if let match = liveRows.first(where: \.isCanonicalBotChat) {
                        return match
                    }
                }
            } catch {
                return nil
            }
            return nil
        }

        // Legacy gateways: canonical Bot Chat can be older than the RPC window -> REST fallback
        if rawItems.count >= 200 {
            let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
            if let res = try? await withFreshAuth(accountId: accountId, baseURL: baseURL, proxy: proxy, operation: { token in
                let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
                defer { session.invalidateAndCancel() }
                return try await jsonRequest(
                    session: session,
                    url: "\(baseURL)/api/sessions?profile=\(encodedProfile)&limit=200&archived=exclude&order=recent",
                    method: "GET",
                    headers: ["Authorization": "Bearer \(token)"]
                )
            }) {
                let restRows = VisibleSessionRowMapper.mapRows(
                    JSONHelper.array(res["sessions"] ?? res["items"] ?? res["data"]).map(JSONHelper.dict)
                )
                if let match = restRows.first(where: \.isCanonicalBotChat) {
                    return match
                }
            }
        }
        return nil
    }

    public func getSessionMessages(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [ChatMessage] {
        try await getSessionMessagesPage(
            accountId: accountId,
            baseURL: baseURL,
            profile: profile,
            sessionId: sessionId,
            limit: 50,
            offset: 0,
            beforeCursor: nil,
            proxy: proxy
        ).messages
    }

    /// Mirrors `getSessionMessages` in `src/main/hermes/hermesDashboardAccount.ts` with
    /// `before_cursor` pagination and HTTP 400 fallback to `offset`.
    public func getSessionMessagesPage(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        limit: Int = 50,
        offset: Int = 0,
        beforeCursor: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> SessionMessagesPage {
        let safeLimit = max(1, min(500, limit))
        let safeOffset = max(0, offset)
        let trimmedCursor = beforeCursor?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let cursor = trimmedCursor, !cursor.isEmpty {
            if cursor.count > 512 || cursor.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) {
                throw HermesError(message: "会话历史游标无效", statusCode: 400)
            }
        }

        let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        func buildURL(useCursor: Bool) -> String {
            var comps = URLComponents(string: "\(baseURL)/api/sessions/\(encodedId)/messages")!
            var items = [
                URLQueryItem(name: "profile", value: profile),
                URLQueryItem(name: "limit", value: String(safeLimit)),
                URLQueryItem(name: "order", value: "latest"),
                URLQueryItem(name: "include_compacted", value: "true")
            ]
            if useCursor, let cursor = trimmedCursor, !cursor.isEmpty {
                items.append(URLQueryItem(name: "before_cursor", value: cursor))
            } else if safeOffset > 0 {
                items.append(URLQueryItem(name: "offset", value: String(safeOffset)))
            }
            comps.queryItems = items
            return comps.url!.absoluteString
        }

        var usedFallback = false
        let res: [String: Any]
        do {
            res = try await withFreshAuth(accountId: accountId, baseURL: baseURL, proxy: proxy) { token in
                let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 25)
                defer { session.invalidateAndCancel() }
                return try await jsonRequest(
                    session: session,
                    url: buildURL(useCursor: trimmedCursor?.isEmpty == false),
                    method: "GET",
                    headers: ["Authorization": "Bearer \(token)"]
                )
            }
        } catch let error as HermesError where trimmedCursor?.isEmpty == false && error.statusCode == 400 {
            usedFallback = true
            res = try await withFreshAuth(accountId: accountId, baseURL: baseURL, proxy: proxy) { token in
                let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 25)
                defer { session.invalidateAndCancel() }
                return try await jsonRequest(
                    session: session,
                    url: buildURL(useCursor: false),
                    method: "GET",
                    headers: ["Authorization": "Bearer \(token)"]
                )
            }
        }

        return try SessionMessagesPageMapper.mapPage(
            response: res,
            requestedLimit: safeLimit,
            requestedOffset: safeOffset,
            cursorFallback: usedFallback
        )
    }

    public func fetchSessionMutationFence(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> SessionMutationFence? {
        let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
        let snapshot: [String: Any]
        do {
            snapshot = try await withFreshAuth(accountId: accountId, baseURL: baseURL, proxy: proxy) { token in
                let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 15)
                defer { session.invalidateAndCancel() }
                return try await jsonRequest(
                    session: session,
                    url: "\(baseURL)/api/sessions/\(encodedId)/mutation-snapshot?profile=\(encodedProfile)",
                    method: "GET",
                    headers: ["Authorization": "Bearer \(token)"]
                )
            }
        } catch let error as HermesError where [404, 405, 501].contains(error.statusCode) {
            return nil
        }

        guard JSONHelper.str(snapshot["session_id"]) == sessionId,
              let exists = JSONHelper.bool(snapshot["exists"]) else {
            throw HermesError(message: "网关未确认当前会话版本")
        }
        if !exists {
            return SessionMutationFence(exists: false)
        }
        guard let rev = JSONHelper.int(snapshot["runtime_revision"]),
              let gen = JSONHelper.int(snapshot["runtime_generation"]) else {
            throw HermesError(message: "网关未确认当前会话版本")
        }
        return SessionMutationFence(exists: true, expectedRevision: rev, expectedGeneration: gen)
    }

    /// Mirrors `updateDashboardSession` in `src/main/hermes/hermesDashboardSessionData.ts` (`PATCH /api/sessions/:id`).
    public func updateSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        title: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        guard !sessionId.isEmpty, !sessionId.hasPrefix("draft-") else {
            throw HermesError(message: "草稿会话无需在网关重命名", statusCode: 400)
        }
        let fence = try await fetchSessionMutationFence(
            accountId: accountId,
            baseURL: baseURL,
            profile: profile,
            sessionId: sessionId,
            proxy: proxy
        )
        if let fence, !fence.exists {
            throw HermesError(message: "此会话已不存在，请刷新会话列表", statusCode: 404)
        }
        var body: [String: Any] = ["profile": profile]
        if let fence {
            body["request_id"] = UUID().uuidString.lowercased()
            body["expected_revision"] = fence.expectedRevision
            body["expected_generation"] = fence.expectedGeneration
        }
        if let title { body["title"] = title.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let pinned { body["pinned"] = pinned }
        if let archived { body["archived"] = archived }

        let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        _ = try await withFreshAuth(accountId: accountId, baseURL: baseURL, proxy: proxy) { token in
            let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
            defer { session.invalidateAndCancel() }
            return try await jsonRequest(
                session: session,
                url: "\(baseURL)/api/sessions/\(encodedId)",
                method: "PATCH",
                headers: ["Authorization": "Bearer \(token)"],
                body: body
            )
        }
    }

    /// Mirrors `rewindSession` in `src/main/hermes/hermesDashboardSessionParity.ts`.
    public func rewindSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        targetMessageId: Int,
        preserveCompactionHandoff: Bool? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> RewindSessionResult {
        guard !sessionId.hasPrefix("draft-") else {
            throw HermesError(message: "当前草稿会话还没有可回退的历史消息", statusCode: 400)
        }
        guard targetMessageId >= 1 else {
            throw HermesError(message: "回退目标消息行号无效", statusCode: 400)
        }

        let requestId = UUID().uuidString.lowercased()
        var payload: [String: Any] = ["target_message_id": targetMessageId]
        if let preserveCompactionHandoff {
            payload["preserve_compaction_handoff"] = preserveCompactionHandoff
        }

        func readFence() async throws -> SessionMutationFence? {
            if let snapshot = try await fetchSessionMutationFence(
                accountId: accountId,
                baseURL: baseURL,
                profile: profile,
                sessionId: sessionId,
                proxy: proxy
            ) {
                if !snapshot.exists {
                    throw HermesError(message: "此会话已不存在，请刷新会话列表", statusCode: 404)
                }
                return snapshot
            }
            // Fallback for older gateways: probe via session.resume
            if let resumed = try? await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "session.resume",
                params: ["profile": profile, "session_id": sessionId, "omit_messages": true],
                timeoutSeconds: 8
            ),
               let rev = JSONHelper.int(resumed["revision"]),
               let gen = JSONHelper.int(resumed["execution_generation"]) {
                return SessionMutationFence(exists: true, expectedRevision: rev, expectedGeneration: gen)
            }
            return nil
        }

        guard var fence = try await readFence() else {
            throw HermesError(message: "当前 Hermes 网关版本不支持会话回退", statusCode: 501, code: "rewind-unsupported")
        }

        var response: [String: Any]?
        for attempt in 0..<2 {
            do {
                response = try await callSocketWithAuthRetry(
                    accountId: accountId,
                    baseURL: baseURL,
                    proxy: proxy,
                    method: "session.mutate",
                    params: [
                        "profile": profile,
                        "session_id": sessionId,
                        "request_id": requestId,
                        "expected_revision": fence.expectedRevision,
                        "expected_generation": fence.expectedGeneration,
                        "operation": "rewind",
                        "payload": payload
                    ]
                )
                break
            } catch let err as HermesError {
                if Self.isUnsupportedRpcError(err) || err.code == "unsupported_control" {
                    throw HermesError(message: "当前 Hermes 网关版本不支持会话回退", statusCode: 501, code: "rewind-unsupported")
                }
                if err.code == "session_busy" || err.code == "session-busy" {
                    throw HermesError(message: "当前会话仍在运行，请先停止当前回复后再回退", statusCode: 409, code: "session_busy")
                }
                if err.code == "invalid_params" {
                    let combined = "\(err.message) \(err.detail ?? "")".lowercased()
                    if combined.contains("compacted") || combined.contains("summary") || combined.contains("压缩") {
                        throw HermesError(message: "该消息已被上下文压缩归档，无法回退到此位置", statusCode: 400, code: "rewind-compacted")
                    }
                    throw HermesError(message: "目标用户消息已不在当前活跃历史中，无法回退", statusCode: 400, code: "invalid_params")
                }
                let isConflict = err.code == "revision_conflict" || err.code == "stale_generation"
                if !isConflict || attempt > 0 { throw err }
                if let rev = err.revision, let gen = err.executionGeneration {
                    fence = SessionMutationFence(exists: true, expectedRevision: rev, expectedGeneration: gen)
                } else if let refreshed = try await readFence() {
                    fence = refreshed
                } else {
                    throw err
                }
            }
        }

        guard let result = response else {
            throw HermesError(message: "会话状态刚刚变化，请刷新后重试回退", statusCode: 409, code: "revision_conflict")
        }
        guard SessionMutationReceiptValidator.matchesRewindReceipt(
            result,
            sessionId: sessionId,
            targetMessageId: targetMessageId,
            requestId: requestId,
            profile: profile
        ) else {
            throw HermesError(message: "网关未确认回退，请刷新会话后再试", statusCode: 409, code: "rewind-unconfirmed")
        }

        let targetObj = JSONHelper.dict(result["target_message"])
        let rawTargetText = SessionMessagesPageMapper.extractMessageText(targetObj["content"])
        return RewindSessionResult(
            sessionId: sessionId,
            rewoundCount: JSONHelper.int(result["rewound_count"]) ?? 0,
            targetMessageId: targetMessageId,
            targetText: rawTargetText.isEmpty ? nil : rawTargetText,
            revision: JSONHelper.int(result["revision"]),
            executionGeneration: JSONHelper.int(result["execution_generation"]),
            newHeadId: JSONHelper.int(result["new_head_id"])
        )
    }

    public func deleteSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        do {
            _ = try await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "session.delete",
                params: ["profile": profile, "session_id": sessionId]
            )
        } catch {
            _ = try await withFreshAuth(accountId: accountId, baseURL: baseURL, proxy: proxy) { token in
                let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
                defer { session.invalidateAndCancel() }
                let encodedId = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
                let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
                return try await jsonRequest(
                    session: session,
                    url: "\(baseURL)/api/sessions/\(encodedId)?profile=\(encodedProfile)",
                    method: "DELETE",
                    headers: ["Authorization": "Bearer \(token)"]
                )
            }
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
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "session.redirect",
            params: [
                "profile": profile,
                "session_id": sessionId,
                "text": text
            ]
        )
    }

    public func interruptSession(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "session.interrupt",
            params: [
                "profile": profile,
                "session_id": sessionId
            ]
        )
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
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "approval.respond",
            params: [
                "profile": profile,
                "session_id": sessionId,
                "request_id": approvalId,
                "choice": decision.hermesChoice
            ]
        )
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
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "clarify.respond",
            params: [
                "profile": profile,
                "session_id": sessionId,
                "request_id": clarifyId,
                "answer": answer
            ]
        )
    }

    /// Streams a chat turn over the Dashboard WebSocket (`session.resume`/`session.create` + `prompt.submit`).
    /// Parses both canonical v1.0 JSON-RPC notifications (`method: "event"`) and legacy flat frames.
    /// On mid-turn disconnect after submission, reconnects and resumes listening without re-submitting the prompt.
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
        var sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)

        // 1. Resume existing session or create a new runtime session
        let runtimeSessionId: String
        let storedSessionId: String
        if let existing = sessionId, !existing.isEmpty, !existing.hasPrefix("draft-") {
            let resumed = try await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "session.resume",
                params: [
                    "profile": profile,
                    "session_id": existing,
                    "omit_messages": true
                ]
            )
            sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
            let resolvedRuntime = JSONHelper.str(resumed["session_id"])
            let resolvedStored = JSONHelper.str(resumed["stored_session_id"])
            runtimeSessionId = resolvedRuntime.isEmpty ? existing : resolvedRuntime
            storedSessionId = resolvedStored.isEmpty ? existing : resolvedStored
        } else {
            var createParams: [String: Any] = ["profile": profile]
            // Initial session (no active session yet) creates the canonical "Bot Chat";
            // explicit new-chat drafts let the gateway auto-generate a topic title.
            if sessionId == nil {
                createParams["title"] = "Bot Chat"
            }
            let created = try await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "session.create",
                params: createParams
            )
            sock = try await socket(accountId: accountId, baseURL: baseURL, proxy: proxy)
            let sid = JSONHelper.str(created["session_id"])
            guard !sid.isEmpty else {
                throw HermesError(message: "网关未返回有效的会话 ID")
            }
            runtimeSessionId = sid
            let stored = JSONHelper.str(created["stored_session_id"])
            storedSessionId = stored.isEmpty ? sid : stored
        }
        onEvent(.sessionResolved(sessionId: storedSessionId))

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
        var (listenerId, stream) = await sock.events()
        var currentSock = sock
        defer {
            let lid = listenerId
            let s = currentSock
            Task { await s.removeListener(lid) }
        }

        let submitParams: [String: Any] = [
            "profile": profile,
            "session_id": runtimeSessionId,
            "text": text,
            "queued": true
        ]
        _ = try await sock.call(method: "prompt.submit", params: submitParams)

        // 4. Consume turn events with mid-stream reconnect recovery (never re-submitting `prompt.submit`).
        var reconnectAttempts = 0
        let maxReconnectAttempts = 2
        var receivedTerminalEvent = false

        while !receivedTerminalEvent {
            for await packet in stream {
                if Task.isCancelled { return }
                guard let parsed = DashboardFrameParser.parse(packet) else { continue }
                guard DashboardFrameParser.matchesTurnSession(
                    parsed,
                    runtimeSessionId: runtimeSessionId,
                    storedSessionId: storedSessionId
                ) else { continue }
                guard let event = DashboardFrameParser.toStreamEvent(parsed, runtimeSessionId: runtimeSessionId) else {
                    continue
                }
                onEvent(event)
                switch event {
                case .completed, .failed:
                    receivedTerminalEvent = true
                default:
                    break
                }
                if receivedTerminalEvent { return }
            }

            if Task.isCancelled { return }

            // Socket stream ended unexpectedly mid-turn: try reconnecting and resuming instead of re-sending prompt.
            if reconnectAttempts >= maxReconnectAttempts {
                // Before surfacing a disconnect error, probe latest stored transcript in case reply completed during disconnect.
                if let page = try? await getSessionMessagesPage(
                    accountId: accountId,
                    baseURL: baseURL,
                    profile: profile,
                    sessionId: storedSessionId,
                    limit: 6,
                    offset: 0,
                    beforeCursor: nil,
                    proxy: proxy
                ),
                   let latestAssistant = page.messages.last,
                   latestAssistant.role == .assistant,
                   !latestAssistant.text.isEmpty {
                    onEvent(.textReplace(latestAssistant.text))
                    onEvent(.completed(finalText: latestAssistant.text))
                    return
                }
                throw HermesError(message: "连接中断，未能确认回复结果；请刷新会话查看历史，避免重复发送")
            }

            reconnectAttempts += 1
            onEvent(.activity(code: "reconnecting", text: "连接中断，正在重连续收 (\(reconnectAttempts)/\(maxReconnectAttempts))…"))
            let backoffNs = UInt64(reconnectAttempts) * 1_200_000_000
            try await Task.sleep(nanoseconds: backoffNs)
            if Task.isCancelled { return }

            await currentSock.removeListener(listenerId)
            let recoveredSock = try await socket(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                forceReconnect: true
            )
            currentSock = recoveredSock
            let nextSub = await recoveredSock.events()
            listenerId = nextSub.id
            stream = nextSub.stream

            // Re-attach to runtime session without submitting the prompt again.
            if let resumed = try? await recoveredSock.call(method: "session.resume", params: [
                "profile": profile,
                "session_id": storedSessionId,
                "omit_messages": true
            ]) {
                let busy = JSONHelper.bool(resumed["busy"] ?? resumed["running"] ?? resumed["active"])
                if busy == false {
                    if let page = try? await getSessionMessagesPage(
                        accountId: accountId,
                        baseURL: baseURL,
                        profile: profile,
                        sessionId: storedSessionId,
                        limit: 6,
                        offset: 0,
                        beforeCursor: nil,
                        proxy: proxy
                    ),
                       let latestAssistant = page.messages.last,
                       latestAssistant.role == .assistant,
                       !latestAssistant.text.isEmpty {
                        onEvent(.textReplace(latestAssistant.text))
                        onEvent(.completed(finalText: latestAssistant.text))
                        return
                    }
                }
            }
        }
    }

    // MARK: - Authenticated Media, Subagents & Background Processes (Phase 2)

    /// Fetches authenticated chat images or downloadable files from the same Dashboard origin.
    /// Rejects off-origin URLs so Bearer tokens are never leaked to external hosts.
    public func fetchChatMedia(
        accountId: String,
        baseURL: String,
        profile: String,
        remotePath: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> Data {
        let verifiedBase = try HermesValidation.normalizeDashboardURL(baseURL)
        let trimmed = remotePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw HermesError(message: "媒体路径为空", statusCode: 400)
        }

        let targetURLString: String
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            guard let baseU = URL(string: verifiedBase),
                  let reqU = URL(string: trimmed),
                  baseU.scheme?.lowercased() == reqU.scheme?.lowercased(),
                  baseU.host?.lowercased() == reqU.host?.lowercased(),
                  baseU.port == reqU.port else {
                throw HermesError(message: "已拦截非同源媒体请求以保护网关凭据", statusCode: 403)
            }
            targetURLString = reqU.absoluteString
        } else if trimmed.hasPrefix("/api/") {
            let separator = trimmed.contains("?") ? "&" : "?"
            let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
            targetURLString = trimmed.contains("profile=")
                ? "\(verifiedBase)\(trimmed)"
                : "\(verifiedBase)\(trimmed)\(separator)profile=\(encodedProfile)"
        } else {
            var comps = URLComponents(string: "\(verifiedBase)/api/chat/image")!
            comps.queryItems = [
                URLQueryItem(name: "profile", value: profile),
                URLQueryItem(name: "path", value: trimmed)
            ]
            targetURLString = comps.url!.absoluteString
        }

        return try await withFreshAuth(accountId: accountId, baseURL: verifiedBase, proxy: proxy) { token in
            let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 45)
            defer { session.invalidateAndCancel() }
            guard let url = URL(string: targetURLString) else {
                throw HermesError(message: "无效的媒体地址", statusCode: 400)
            }
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (data, response) = try await session.data(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 401 {
                throw HermesError(message: "登录已过期", statusCode: 401, isAuthExpired: true)
            }
            guard (200..<300).contains(status), !data.isEmpty else {
                throw HermesError(message: "加载媒体失败 (HTTP \(status))", statusCode: status)
            }
            return data
        }
    }

    public func getSessionSubagents(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [SubagentView] {
        guard !sessionId.hasPrefix("draft-") else { return [] }
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "subagent.list",
            params: ["profile": profile, "session_id": sessionId]
        )
        return JSONHelper.array(res["subagents"]).map(JSONHelper.dict).compactMap { row in
            let sid = JSONHelper.str(row["subagent_id"] ?? row["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !sid.isEmpty else { return nil }
            let goal = JSONHelper.str(row["goal"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let status = JSONHelper.str(row["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return SubagentView(
                id: sid,
                subagentId: sid,
                delegationId: JSONHelper.str(row["delegation_id"]).isEmpty ? nil : JSONHelper.str(row["delegation_id"]),
                goal: goal.isEmpty ? "子代理任务" : goal,
                status: status.isEmpty ? "unknown" : status,
                model: JSONHelper.str(row["model"]).isEmpty ? nil : JSONHelper.str(row["model"]),
                toolCount: JSONHelper.int(row["tool_count"]),
                lastTool: JSONHelper.str(row["tool_name"] ?? row["last_tool"]).isEmpty ? nil : JSONHelper.str(row["tool_name"] ?? row["last_tool"]),
                result: JSONHelper.str(row["summary"] ?? row["result"]).isEmpty ? nil : JSONHelper.str(row["summary"] ?? row["result"])
            )
        }
    }

    public func getBackgroundProcesses(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [BackgroundProcessView] {
        guard !sessionId.hasPrefix("draft-") else { return [] }
        let res = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "process.list",
            params: ["profile": profile, "session_id": sessionId]
        )
        return JSONHelper.array(res["processes"] ?? res["items"]).map(JSONHelper.dict).compactMap { row in
            let pidStr = JSONHelper.str(row["id"] ?? row["process_id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !pidStr.isEmpty else { return nil }
            let cmd = JSONHelper.str(row["command"] ?? row["cmd"])
            let status = JSONHelper.str(row["status"])
            let log = JSONHelper.str(row["output"] ?? row["log"] ?? row["tail"])
            return BackgroundProcessView(
                id: pidStr,
                command: cmd.isEmpty ? pidStr : cmd,
                status: status.isEmpty ? "running" : status,
                pid: JSONHelper.int(row["pid"]),
                startedAt: JSONHelper.date(row["started_at"]),
                logTail: log.isEmpty ? nil : String(log.suffix(4000))
            )
        }
    }

    public func stopBackgroundProcess(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        processId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        guard !sessionId.hasPrefix("draft-"), !processId.isEmpty else { return }
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "process.stop",
            params: ["profile": profile, "session_id": sessionId, "process_id": processId]
        )
    }

    public func syncIntelligentUISkill(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> Bool {
        let verifiedBase = try HermesValidation.normalizeDashboardURL(baseURL)
        let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
        return try await withFreshAuth(accountId: accountId, baseURL: verifiedBase, proxy: proxy) { token in
            let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
            defer { session.invalidateAndCancel() }
            let listRes = try await jsonRequest(
                session: session,
                url: "\(verifiedBase)/api/skills?profile=\(encodedProfile)",
                method: "GET",
                headers: ["Authorization": "Bearer \(token)"]
            )
            let rows = JSONHelper.array(listRes["skills"] ?? listRes["items"]).map(JSONHelper.dict)
            if let existing = rows.first(where: { JSONHelper.str($0["name"]) == IntelligentUISkill.name }) {
                let existingContent = JSONHelper.str(existing["content"])
                if IntelligentUISkill.extractVersion(from: existingContent) == IntelligentUISkill.version {
                    return false // Already up to date
                }
            }
            _ = try await jsonRequest(
                session: session,
                url: "\(verifiedBase)/api/skills?profile=\(encodedProfile)",
                method: "POST",
                headers: ["Authorization": "Bearer \(token)"],
                body: [
                    "name": IntelligentUISkill.name,
                    "content": IntelligentUISkill.content,
                    "profile": profile,
                    "enabled": true
                ]
            )
            return true
        }
    }

    // MARK: - Voice Transcription & Speech Synthesis (Phase 5)

    public func speakText(
        accountId: String,
        baseURL: String,
        profile: String,
        text: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> (data: Data, mimeType: String) {
        let verifiedBase = try HermesValidation.normalizeDashboardURL(baseURL)
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw HermesError(message: "请输入要朗读的文本", statusCode: 400)
        }
        let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
        return try await withFreshAuth(accountId: accountId, baseURL: verifiedBase, proxy: proxy) { token in
            let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 45)
            defer { session.invalidateAndCancel() }
            let res = try await jsonRequest(
                session: session,
                url: "\(verifiedBase)/api/audio/speak?profile=\(encodedProfile)",
                method: "POST",
                headers: ["Authorization": "Bearer \(token)"],
                body: ["text": String(trimmed.prefix(SpeechChunker.defaultLimit))]
            )
            let dataUrl = JSONHelper.str(res["data_url"])
            guard let decoded = PCMAndWAVEncoder.decodeAudioDataURL(dataUrl) else {
                throw HermesError(message: "网关未返回有效的语音音频", statusCode: 502)
            }
            return (decoded.data, decoded.mimeType)
        }
    }

    public func transcribeAudio(
        accountId: String,
        baseURL: String,
        profile: String,
        wavData: Data,
        mimeType: String = "audio/wav",
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> String {
        let verifiedBase = try HermesValidation.normalizeDashboardURL(baseURL)
        guard !wavData.isEmpty else {
            throw HermesError(message: "音频数据为空", statusCode: 400)
        }
        let encodedProfile = profile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? profile
        let dataUrl = "data:\(mimeType);base64,\(wavData.base64EncodedString())"
        return try await withFreshAuth(accountId: accountId, baseURL: verifiedBase, proxy: proxy) { token in
            let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 60)
            defer { session.invalidateAndCancel() }
            let res = try await jsonRequest(
                session: session,
                url: "\(verifiedBase)/api/audio/transcribe?profile=\(encodedProfile)",
                method: "POST",
                headers: ["Authorization": "Bearer \(token)"],
                body: ["data_url": dataUrl, "mime_type": mimeType]
            )
            return JSONHelper.str(res["transcript"] ?? res["text"])
        }
    }

    public func openVoiceTranscribeSocket(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> (session: URLSession, wsTask: URLSessionWebSocketTask) {
        let verifiedBase = try HermesValidation.normalizeDashboardURL(baseURL)
        let token = try await validAccessToken(accountId: accountId, baseURL: verifiedBase, proxy: proxy)
        guard var comps = URLComponents(string: "\(verifiedBase)/api/audio/transcribe-stream") else {
            throw HermesError(message: "无效的语音流地址")
        }
        comps.scheme = (comps.scheme == "http") ? "ws" : "wss"
        comps.queryItems = [URLQueryItem(name: "profile", value: profile)]
        guard let wsURL = comps.url else {
            throw HermesError(message: "无法构建语音流地址")
        }
        let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: 20)
        var req = URLRequest(url: wsURL)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let wsTask = session.webSocketTask(with: req)
        wsTask.maximumMessageSize = 2 * 1024 * 1024
        wsTask.resume()
        return (session, wsTask)
    }

    private static func isListScopeFallbackError(_ error: HermesError) -> Bool {
        error.code == "invalid_params"
            || error.statusCode == -32602
            || error.statusCode == 4000
            || (error.statusCode == 4001 && (error.code == nil || error.code == "invalid_params"))
    }

    private static func isUnsupportedRpcError(_ error: HermesError) -> Bool {
        error.statusCode == -32601
            || error.statusCode == 405
            || error.statusCode == 501
            || error.code == "method_not_found"
            || error.code == "unsupported"
    }

    // MARK: - Helpers

    internal func dashboardRequest(
        accountId: String,
        baseURL: String,
        path: String,
        method: String = "GET",
        body: [String: Any]? = nil,
        timeoutSeconds: TimeInterval = 30,
        proxy: ProxyConfig = ProxyConfig(),
        redactSecrets extraSecrets: [String] = []
    ) async throws -> [String: Any] {
        let verifiedBase = try HermesValidation.normalizeDashboardURL(baseURL)
        do {
            return try await withFreshAuth(accountId: accountId, baseURL: verifiedBase, proxy: proxy) { token in
                let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: timeoutSeconds)
                defer { session.invalidateAndCancel() }
                return try await jsonRequest(
                    session: session,
                    url: "\(verifiedBase)\(path)",
                    method: method,
                    headers: ["Authorization": "Bearer \(token)"],
                    body: body
                )
            }
        } catch let err as HermesError {
            throw Self.scrubbedError(err, extraSecrets: extraSecrets)
        } catch {
            throw HermesError(message: Self.scrubSecrets(error.localizedDescription, extraSecrets: extraSecrets))
        }
    }

    internal func dashboardRequestAny(
        accountId: String,
        baseURL: String,
        path: String,
        method: String = "GET",
        body: [String: Any]? = nil,
        timeoutSeconds: TimeInterval = 30,
        proxy: ProxyConfig = ProxyConfig(),
        redactSecrets extraSecrets: [String] = []
    ) async throws -> Any {
        let verifiedBase = try HermesValidation.normalizeDashboardURL(baseURL)
        do {
            return try await withFreshAuth(accountId: accountId, baseURL: verifiedBase, proxy: proxy) { token in
                let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: timeoutSeconds)
                defer { session.invalidateAndCancel() }
                return try await jsonAnyRequest(
                    session: session,
                    url: "\(verifiedBase)\(path)",
                    method: method,
                    headers: ["Authorization": "Bearer \(token)"],
                    body: body
                )
            }
        } catch let err as HermesError {
            throw Self.scrubbedError(err, extraSecrets: extraSecrets)
        } catch {
            throw HermesError(message: Self.scrubSecrets(error.localizedDescription, extraSecrets: extraSecrets))
        }
    }

    internal func dashboardBinaryRequest(
        accountId: String,
        baseURL: String,
        path: String,
        method: String = "GET",
        timeoutSeconds: TimeInterval = 60,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> (data: Data, contentType: String?, suggestedFilename: String?) {
        let verifiedBase = try HermesValidation.normalizeDashboardURL(baseURL)
        return try await withFreshAuth(accountId: accountId, baseURL: verifiedBase, proxy: proxy) { token in
            let session = try HermesSessionFactory.makeSession(proxy: proxy, timeoutInterval: timeoutSeconds)
            defer { session.invalidateAndCancel() }
            guard let url = URL(string: "\(verifiedBase)\(path)") else {
                throw HermesError(message: "请求地址无效")
            }
            var request = URLRequest(url: url)
            request.httpMethod = method
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (data, response) = try await session.data(for: request)
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 0
            if status == 401 || status == 403 {
                throw HermesError(
                    message: status == 401 ? "Hermes 验证失败或登录已过期，请重新登录" : "没有权限执行该操作 (HTTP 403)",
                    statusCode: status,
                    isAuthExpired: status == 401
                )
            }
            guard (200..<300).contains(status) else {
                throw HermesError(message: "下载失败 (HTTP \(status))", statusCode: status)
            }
            let contentType = http?.value(forHTTPHeaderField: "Content-Type")
            let disposition = http?.value(forHTTPHeaderField: "Content-Disposition")
            let suggested = disposition.flatMap { Self.extractDispositionFilename($0) }
            return (data, contentType, suggested)
        }
    }

    private static func extractDispositionFilename(_ header: String) -> String? {
        if let range = header.range(of: #"filename\*?=(?:UTF-8'')?\"?([^\";]+)\"?"#, options: [.regularExpression, .caseInsensitive]) {
            let match = String(header[range])
            if let eq = match.firstIndex(of: "=") {
                let raw = String(match[match.index(after: eq)...])
                    .replacingOccurrences(of: "UTF-8''", with: "", options: .caseInsensitive)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\" "))
                return raw.removingPercentEncoding ?? raw
            }
        }
        return nil
    }

    internal static func scrubSecrets(_ text: String, extraSecrets: [String] = []) -> String {
        var result = HermesValidation.redactSecrets(text)
        for secret in extraSecrets {
            let trimmed = secret.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.count >= 3 {
                result = result.replacingOccurrences(of: trimmed, with: "[REDACTED]")
            }
        }
        return result
    }

    internal static func scrubbedError(_ error: HermesError, extraSecrets: [String] = []) -> HermesError {
        HermesError(
            message: scrubSecrets(error.message, extraSecrets: extraSecrets),
            statusCode: error.statusCode,
            code: error.code,
            isAuthExpired: error.isAuthExpired,
            detail: error.detail.map { scrubSecrets($0, extraSecrets: extraSecrets) },
            revision: error.revision,
            executionGeneration: error.executionGeneration
        )
    }

    internal static func profileQuery(_ profile: String, extra: [URLQueryItem] = []) -> String {
        var comps = URLComponents()
        var items = [URLQueryItem(name: "profile", value: profile.isEmpty ? "default" : profile)]
        items.append(contentsOf: extra)
        comps.queryItems = items
        return comps.percentEncodedQuery ?? "profile=default"
    }

    internal func jsonAnyRequest(
        session: URLSession,
        url urlString: String,
        method: String,
        headers: [String: String] = [:],
        body: [String: Any]? = nil
    ) async throws -> Any {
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
        let rawObj = try? JSONSerialization.jsonObject(with: data)
        let parsed = rawObj as? [String: Any] ?? [:]
        if status == 401 || status == 403 {
            let msg = JSONHelper.str(parsed["detail"] ?? parsed["error"] ?? parsed["message"])
            throw HermesError(
                message: msg.isEmpty
                    ? (status == 401 ? "Hermes 验证失败或登录已过期，请重新登录" : "没有权限执行该 Hermes Dashboard 操作 (HTTP 403)")
                    : msg,
                statusCode: status,
                isAuthExpired: status == 401
            )
        }
        guard (200..<300).contains(status) else {
            let msg = JSONHelper.str(parsed["detail"] ?? parsed["error"] ?? parsed["message"])
            throw HermesError(message: msg.isEmpty ? "Hermes Dashboard 请求失败 (HTTP \(status))" : msg, statusCode: status)
        }
        return rawObj ?? [String: Any]()
    }

    internal func jsonRequest(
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
                message: msg.isEmpty
                    ? (status == 401 ? "Hermes 验证失败或登录已过期，请重新登录" : "没有权限执行该 Hermes Dashboard 操作 (HTTP 403)")
                    : msg,
                statusCode: status,
                isAuthExpired: status == 401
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
