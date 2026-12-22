import Foundation
import Network

public struct HermesError: LocalizedError, Sendable {
    public let message: String
    public let statusCode: Int
    public let code: String?
    public let isAuthExpired: Bool
    public let detail: String?
    public let revision: Int?
    public let executionGeneration: Int?

    public init(
        message: String,
        statusCode: Int = 0,
        code: String? = nil,
        isAuthExpired: Bool = false,
        detail: String? = nil,
        revision: Int? = nil,
        executionGeneration: Int? = nil
    ) {
        self.message = message
        self.statusCode = statusCode
        self.code = code
        self.isAuthExpired = isAuthExpired
        self.detail = detail
        self.revision = revision
        self.executionGeneration = executionGeneration
    }

    public var errorDescription: String? { message }
}

/// Prevents URLSession from auto-following 302 redirects during Dashboard PKCE authorize,
/// matching `redirect: 'manual'` in `hermesDashboard.ts`.
public final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    public override init() { super.init() }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

/// Builds URLSession instances honoring macOS System Proxy by default,
/// or per-account HTTP/HTTPS/SOCKS5 proxies via macOS 14 `ProxyConfiguration`.
public enum HermesSessionFactory {
    public static func makeSession(
        proxy: ProxyConfig = ProxyConfig(),
        timeoutInterval: TimeInterval = 30,
        delegate: URLSessionDelegate? = nil
    ) throws -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeoutInterval
        config.timeoutIntervalForResource = 300
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false

        if proxy.mode == .custom {
            let trimmed = proxy.url.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let parsed = URL(string: trimmed),
                  let scheme = parsed.scheme?.lowercased(),
                  let host = parsed.host, !host.isEmpty else {
                throw HermesError(message: "代理地址无效，已拒绝直连发送（请检查账号代理设置）")
            }
            let portNumber = parsed.port ?? (scheme.hasPrefix("socks") ? 1080 : (scheme == "https" ? 443 : 8080))
            guard let nwPort = NWEndpoint.Port(rawValue: UInt16(portNumber)) else {
                throw HermesError(message: "代理端口无效")
            }
            let endpoint = NWEndpoint.hostPort(host: NWEndpoint.Host(host), port: nwPort)
            var proxyConfig: ProxyConfiguration
            if scheme == "socks5" || scheme == "socks5h" || scheme == "socks" {
                proxyConfig = ProxyConfiguration(socksv5Proxy: endpoint)
            } else if scheme == "http" || scheme == "https" {
                proxyConfig = ProxyConfiguration(httpCONNECTProxy: endpoint, tlsOptions: scheme == "https" ? NWProtocolTLS.Options() : nil)
            } else {
                throw HermesError(message: "仅支持 http / https / socks5 代理协议")
            }
            if let user = parsed.user, !user.isEmpty {
                proxyConfig.applyCredential(username: user, password: parsed.password ?? "")
            }
            config.proxyConfigurations = [proxyConfig]
        }

        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }
}

// MARK: - Incremental Server-Sent Events (SSE) Parser

public struct SSEFrame: Equatable, Sendable {
    public var event: String
    public var data: String

    public init(event: String = "message", data: String) {
        self.event = event
        self.data = data
    }
}

public struct SSEParser: Sendable {
    private var currentEvent: String = "message"
    private var dataLines: [String] = []

    public init() {}

    /// Feed a single line (without trailing `\r` / `\n`). Returns a completed frame on blank line.
    public mutating func feedLine(_ rawLine: String) -> SSEFrame? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty {
            return flush()
        }
        if line.hasPrefix(":") {
            return nil
        }
        if let colonIndex = line.firstIndex(of: ":") {
            let field = String(line[..<colonIndex])
            var value = String(line[line.index(after: colonIndex)...])
            if value.hasPrefix(" ") {
                value.removeFirst()
            }
            switch field {
            case "event":
                currentEvent = value.isEmpty ? "message" : value
            case "data":
                dataLines.append(value)
            default:
                break
            }
        } else if line == "data" {
            dataLines.append("")
        }
        return nil
    }

    public mutating func flush() -> SSEFrame? {
        guard !dataLines.isEmpty else {
            currentEvent = "message"
            return nil
        }
        let frame = SSEFrame(event: currentEvent, data: dataLines.joined(separator: "\n"))
        currentEvent = "message"
        dataLines.removeAll(keepingCapacity: true)
        return frame
    }
}
