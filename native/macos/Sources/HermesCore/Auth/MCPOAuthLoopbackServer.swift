import Foundation
import Network

/// Parsed OAuth loopback callback payload received on `GET http://127.0.0.1:<port>/callback`.
public struct MCPOAuthCallbackQuery: Equatable, Sendable {
    public let code: String
    public let state: String
    public let error: String
    public let iss: String

    public init(code: String = "", state: String = "", error: String = "", iss: String = "") {
        self.code = code
        self.state = state
        self.error = error
        self.iss = iss
    }
}

/// Native `Network.framework` (`NWListener`) loopback callback server bound strictly to `127.0.0.1`
/// on an ephemeral port. Mirrors Electron `src/main/hermes/hermesMcpOAuth.ts`:
/// - Only serves `GET /callback` (404 for other paths/methods, 400 for malformed HTTP request line).
/// - Static CSP (`default-src 'none'; sandbox`), `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
/// - Never reflects query parameters into the HTML body.
/// - Single-use callback handling + loginVersion fencing + 5-min TTL & deterministic cleanup.
public actor MCPOAuthLoopbackServer {
    public static let defaultTTLSeconds: TimeInterval = 5 * 60

    public static let staticCallbackHTML =
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>Hermes Bot</title></head>" +
        "<body><p>MCP 授权回调已接收，请返回 Hermes Bot 应用查看状态。</p></body></html>"

    public static let staticUnavailableHTML =
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>Hermes Bot</title></head>" +
        "<body><p>该授权回调已失效或已完成处理，请返回 Hermes Bot 应用。</p></body></html>"

    public let accountId: String
    public let serverName: String
    public let expectedLoginVersion: UInt64

    private let loginVersionProvider: @Sendable (String) async -> UInt64
    private let onCallback: @Sendable (String, MCPOAuthCallbackQuery) async -> Void
    private var onClosed: (@Sendable () async -> Void)?
    private let queue = DispatchQueue(label: "com.thauma109.hermesbot.mcp-oauth-loopback", qos: .userInitiated)

    private var listener: NWListener?
    private var activeConnections: [ObjectIdentifier: NWConnection] = [:]
    private var sessionId: String?
    private var handled = false
    private var closed = false
    private var ttlTask: Task<Void, Never>?
    private var boundPort: UInt16 = 0

    public init(
        accountId: String,
        serverName: String,
        expectedLoginVersion: UInt64,
        loginVersionProvider: @escaping @Sendable (String) async -> UInt64,
        onCallback: @escaping @Sendable (String, MCPOAuthCallbackQuery) async -> Void
    ) {
        self.accountId = accountId
        self.serverName = serverName
        self.expectedLoginVersion = expectedLoginVersion
        self.loginVersionProvider = loginVersionProvider
        self.onCallback = onCallback
    }

    public var isClosed: Bool { closed }
    public var redirectURI: String { "http://127.0.0.1:\(boundPort)/callback" }
    public var boundSessionId: String? { sessionId }

    /// Binds strictly to `127.0.0.1` on an OS-assigned ephemeral port and starts TTL countdown.
    public func start(ttlSeconds: TimeInterval = MCPOAuthLoopbackServer.defaultTTLSeconds) async throws -> String {
        guard !closed else {
            throw HermesError(message: "MCP OAuth 回调监听已关闭", statusCode: 409)
        }
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(
            host: .ipv4(.loopback),
            port: .any
        )

        let nwListener: NWListener
        do {
            nwListener = try NWListener(using: parameters)
        } catch {
            throw HermesError(message: "无法启动本地 MCP OAuth 回调监听：\(error.localizedDescription)")
        }

        self.listener = nwListener

        let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
            let settled = LockedFlag()

            nwListener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if settled.trySet() {
                        if let p = nwListener.port?.rawValue, p > 0 {
                            continuation.resume(returning: p)
                        } else {
                            continuation.resume(throwing: HermesError(message: "无法分配本地 MCP OAuth 回调端口"))
                        }
                    }
                case .failed(let error):
                    if settled.trySet() {
                        continuation.resume(throwing: HermesError(message: "无法启动本地 MCP OAuth 回调监听：\(error.localizedDescription)"))
                    }
                case .cancelled:
                    if settled.trySet() {
                        continuation.resume(throwing: HermesError(message: "本地 MCP OAuth 回调监听已取消", statusCode: 409))
                    }
                default:
                    break
                }
            }

            nwListener.newConnectionHandler = { [weak self] connection in
                Task { await self?.acceptConnection(connection) }
            }

            nwListener.start(queue: queue)
        }

        self.boundPort = port
        let clampedTTL = max(0.05, ttlSeconds)
        ttlTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(clampedTTL * 1_000_000_000))
            guard !Task.isCancelled else { return }
            await self?.close(force: true)
        }

        return "http://127.0.0.1:\(port)/callback"
    }

    public func bindSession(_ sessionId: String, onClosed: (@Sendable () async -> Void)? = nil) {
        self.sessionId = sessionId
        if let onClosed {
            self.onClosed = onClosed
        }
    }

    public func setOnClosed(_ handler: (@Sendable () async -> Void)?) {
        self.onClosed = handler
    }

    public func close(force: Bool = true) {
        guard !closed else { return }
        closed = true
        ttlTask?.cancel()
        ttlTask = nil
        listener?.stateUpdateHandler = nil
        listener?.newConnectionHandler = nil
        listener?.cancel()
        listener = nil
        if force {
            for connection in activeConnections.values {
                connection.cancel()
            }
            activeConnections.removeAll()
        }
        let closedHandler = onClosed
        onClosed = nil
        if let closedHandler {
            Task { await closedHandler() }
        }
    }

    private func acceptConnection(_ connection: NWConnection) {
        if closed {
            connection.cancel()
            return
        }
        let key = ObjectIdentifier(connection)
        activeConnections[key] = connection
        connection.stateUpdateHandler = { [weak self] state in
            if case .cancelled = state {
                Task { await self?.removeConnection(key) }
            } else if case .failed = state {
                Task { await self?.removeConnection(key) }
            }
        }
        connection.start(queue: queue)
        readHTTPRequest(connection: connection, buffer: Data())
    }

    private func removeConnection(_ key: ObjectIdentifier) {
        activeConnections.removeValue(forKey: key)
    }

    private nonisolated func readHTTPRequest(connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            if error != nil {
                connection.cancel()
                return
            }
            var accumulated = buffer
            if let data {
                accumulated.append(data)
            }
            let headerEnd = Data("\r\n\r\n".utf8)
            if accumulated.range(of: headerEnd) != nil || isComplete || accumulated.count >= 16_384 {
                Task { await self.handleRawRequest(accumulated, on: connection) }
            } else {
                self.readHTTPRequest(connection: connection, buffer: accumulated)
            }
        }
    }

    private func handleRawRequest(_ rawData: Data, on connection: NWConnection) async {
        guard let rawText = String(data: rawData, encoding: .utf8),
              let firstLine = rawText.components(separatedBy: "\r\n").first else {
            await sendStaticResponse(on: connection, statusCode: 400, reason: "Bad Request", contentType: "text/html; charset=utf-8", body: Self.staticUnavailableHTML)
            return
        }
        let parts = firstLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2 else {
            await sendStaticResponse(on: connection, statusCode: 400, reason: "Bad Request", contentType: "text/html; charset=utf-8", body: Self.staticUnavailableHTML)
            return
        }
        let method = String(parts[0]).uppercased()
        let rawTarget = String(parts[1])
        guard let components = URLComponents(string: "http://127.0.0.1\(rawTarget.hasPrefix("/") ? rawTarget : "/\(rawTarget)")") else {
            await sendStaticResponse(on: connection, statusCode: 400, reason: "Bad Request", contentType: "text/html; charset=utf-8", body: Self.staticUnavailableHTML)
            return
        }

        guard method == "GET", components.path == "/callback" else {
            await sendStaticResponse(on: connection, statusCode: 404, reason: "Not Found", contentType: "text/plain; charset=utf-8", body: "Not Found")
            return
        }

        guard !closed, !handled, let sid = sessionId, !sid.isEmpty else {
            await sendStaticResponse(on: connection, statusCode: 409, reason: "Conflict", contentType: "text/html; charset=utf-8", body: Self.staticUnavailableHTML)
            return
        }
        handled = true

        let liveVersion = await loginVersionProvider(accountId)
        if liveVersion != expectedLoginVersion {
            await sendStaticResponse(on: connection, statusCode: 409, reason: "Conflict", contentType: "text/html; charset=utf-8", body: Self.staticUnavailableHTML)
            close(force: false)
            return
        }

        let items = components.queryItems ?? []
        let query = MCPOAuthCallbackQuery(
            code: items.first(where: { $0.name == "code" })?.value ?? "",
            state: items.first(where: { $0.name == "state" })?.value ?? "",
            error: items.first(where: { $0.name == "error" })?.value ?? "",
            iss: items.first(where: { $0.name == "iss" })?.value ?? ""
        )

        await onCallback(sid, query)
        await sendStaticResponse(on: connection, statusCode: 200, reason: "OK", contentType: "text/html; charset=utf-8", body: Self.staticCallbackHTML)
        close(force: false)
    }

    private func sendStaticResponse(
        on connection: NWConnection,
        statusCode: Int,
        reason: String,
        contentType: String,
        body: String
    ) async {
        let bodyData = Data(body.utf8)
        let header =
            "HTTP/1.1 \(statusCode) \(reason)\r\n" +
            "Content-Type: \(contentType)\r\n" +
            "Content-Security-Policy: default-src 'none'; sandbox\r\n" +
            "X-Content-Type-Options: nosniff\r\n" +
            "Cache-Control: no-store\r\n" +
            "Content-Length: \(bodyData.count)\r\n" +
            "Connection: close\r\n\r\n"
        var payload = Data(header.utf8)
        payload.append(bodyData)

        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            connection.send(content: payload, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                connection.cancel()
                continuation.resume()
            })
        }
        activeConnections.removeValue(forKey: ObjectIdentifier(connection))
    }
}

/// Thread-safe one-shot flag for `NWListener` state continuation settlement.
private final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var isSet = false

    func trySet() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if isSet { return false }
        isSet = true
        return true
    }
}

/// Coordinates active & pending MCP OAuth loopback servers per `(accountId, sessionId)`.
/// Guarantees deterministic cleanup on account logout / loginVersion bump / superseding start / cancel.
public actor MCPOAuthLoopbackCoordinator {
    private var activeListeners: [String: MCPOAuthLoopbackServer] = [:]
    private var pendingListeners: [ObjectIdentifier: MCPOAuthLoopbackServer] = [:]

    public init() {}

    private func key(accountId: String, sessionId: String) -> String {
        "\(accountId):\(sessionId)"
    }

    public func activeListenerCount() -> Int {
        activeListeners.count
    }

    public func pendingListenerCount() -> Int {
        pendingListeners.count
    }

    /// Cancels any existing pending listeners for `(accountId, serverName)` and creates a fresh loopback server.
    public func beginListener(
        accountId: String,
        serverName: String,
        expectedLoginVersion: UInt64,
        ttlSeconds: TimeInterval = MCPOAuthLoopbackServer.defaultTTLSeconds,
        loginVersionProvider: @escaping @Sendable (String) async -> UInt64,
        onCallback: @escaping @Sendable (String, MCPOAuthCallbackQuery) async -> Void
    ) async throws -> (server: MCPOAuthLoopbackServer, redirectURI: String) {
        for (id, existing) in pendingListeners where existing.accountId == accountId && existing.serverName == serverName {
            pendingListeners.removeValue(forKey: id)
            await existing.close(force: true)
        }
        let server = MCPOAuthLoopbackServer(
            accountId: accountId,
            serverName: serverName,
            expectedLoginVersion: expectedLoginVersion,
            loginVersionProvider: loginVersionProvider,
            onCallback: onCallback
        )
        let oid = ObjectIdentifier(server)
        pendingListeners[oid] = server
        await server.setOnClosed { [weak self] in
            await self?.removePending(oid)
        }
        do {
            let redirectURI = try await server.start(ttlSeconds: ttlSeconds)
            if await server.isClosed {
                pendingListeners.removeValue(forKey: oid)
                throw HermesError(message: "MCP OAuth 授权已被新的请求取代或取消", statusCode: 409)
            }
            return (server, redirectURI)
        } catch {
            pendingListeners.removeValue(forKey: oid)
            await server.close(force: true)
            throw error
        }
    }

    /// Promotes a pending server to active once the gateway returns `sessionId`, closing any superseded listener.
    public func activateListener(_ server: MCPOAuthLoopbackServer, sessionId: String) async {
        pendingListeners.removeValue(forKey: ObjectIdentifier(server))
        // Close any superseded active listener for the same account + MCP server
        for (k, existing) in activeListeners where existing.accountId == server.accountId && existing.serverName == server.serverName {
            activeListeners.removeValue(forKey: k)
            await existing.close(force: true)
        }
        let k = key(accountId: server.accountId, sessionId: sessionId)
        await server.bindSession(sessionId) { [weak self] in
            await self?.removeActive(k, expected: ObjectIdentifier(server))
        }
        activeListeners[k] = server
    }

    private func removePending(_ id: ObjectIdentifier) {
        pendingListeners.removeValue(forKey: id)
    }

    private func removeActive(_ k: String, expected: ObjectIdentifier) {
        if let existing = activeListeners[k], ObjectIdentifier(existing) == expected {
            activeListeners.removeValue(forKey: k)
        }
    }

    public func discardPending(_ server: MCPOAuthLoopbackServer) async {
        pendingListeners.removeValue(forKey: ObjectIdentifier(server))
        await server.close(force: true)
    }

    public func closeListener(accountId: String, sessionId: String) async {
        let k = key(accountId: accountId, sessionId: sessionId)
        if let server = activeListeners.removeValue(forKey: k) {
            await server.close(force: true)
        }
    }

    public func cleanupAccount(_ accountId: String) async {
        for (id, server) in pendingListeners where server.accountId == accountId {
            pendingListeners.removeValue(forKey: id)
            await server.close(force: true)
        }
        for (k, server) in activeListeners where server.accountId == accountId {
            activeListeners.removeValue(forKey: k)
            await server.close(force: true)
        }
    }

    public func cleanupAll() async {
        let allPending = Array(pendingListeners.values)
        pendingListeners.removeAll()
        for server in allPending {
            await server.close(force: true)
        }
        let allActive = Array(activeListeners.values)
        activeListeners.removeAll()
        for server in allActive {
            await server.close(force: true)
        }
    }
}
