import Foundation

public enum HermesValidationError: LocalizedError, Equatable, Sendable {
    case invalidDashboardURL(String)
    case invalidAPIURL(String)
    case invalidProfileName

    public var errorDescription: String? {
        switch self {
        case .invalidDashboardURL(let reason): return reason
        case .invalidAPIURL(let reason): return reason
        case .invalidProfileName: return "Hermes Profile 名称无效 / Invalid Hermes profile name"
        }
    }
}

public enum HermesValidation {
    /// Mirrors `normalizeDashboardUrl` in `src/main/hermes/hermesDashboard.ts`.
    public static func normalizeDashboardURL(_ raw: String) throws -> String {
        let input = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty, input.count <= 2048 else {
            throw HermesValidationError.invalidDashboardURL("请输入有效的 Hermes Dashboard 地址")
        }
        if input.contains("\\") || input.unicodeScalars.contains(where: { $0.value <= 0x20 || $0.value == 0x7F }) {
            throw HermesValidationError.invalidDashboardURL("Hermes Dashboard 地址无效")
        }
        let candidate = input.contains("://") ? input : "https://\(input)"
        guard let components = URLComponents(string: candidate),
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty else {
            throw HermesValidationError.invalidDashboardURL("Hermes Dashboard 地址无效")
        }
        if components.user != nil || components.password != nil || components.query != nil || components.fragment != nil {
            throw HermesValidationError.invalidDashboardURL("Hermes Dashboard 地址不能包含凭据、查询参数或锚点")
        }
        let path = components.path
        if path.contains("//") {
            throw HermesValidationError.invalidDashboardURL("Hermes Dashboard 地址路径无效")
        }
        let isLoopbackHost = host == "127.0.0.1" || host == "::1" || host == "[::1]"
        if scheme != "https" {
            guard scheme == "http", isLoopbackHost else {
                throw HermesValidationError.invalidDashboardURL("账号密码登录需要 HTTPS；仅本机 127.0.0.1 或 [::1] 可用 HTTP")
            }
        }
        var cleanPath = path
        while cleanPath.hasSuffix("/") {
            cleanPath.removeLast()
        }
        let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        let portPart = components.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(formattedHost)\(portPart)\(cleanPath)"
    }

    /// Mirrors `normalizeHermesBaseUrl` for Hermes API Server (API Key mode).
    public static func normalizeAPIBaseURL(_ raw: String) throws -> String {
        let input = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty, input.count <= 2048 else {
            throw HermesValidationError.invalidAPIURL("请输入有效的 Hermes API Server 地址")
        }
        let candidate = input.contains("://") ? input : "https://\(input)"
        guard let components = URLComponents(string: candidate),
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty else {
            throw HermesValidationError.invalidAPIURL("Hermes API Server 地址无效")
        }
        if components.user != nil || components.password != nil || components.query != nil || components.fragment != nil {
            throw HermesValidationError.invalidAPIURL("API 地址不能包含凭据或查询参数")
        }
        let isLoopback = host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
        if scheme != "https" && !(scheme == "http" && isLoopback) {
            throw HermesValidationError.invalidAPIURL("远程节点需要 HTTPS；本机地址可使用 HTTP")
        }
        var cleanPath = components.path
        while cleanPath.hasSuffix("/") {
            cleanPath.removeLast()
        }
        if cleanPath.hasSuffix("/v1") {
            cleanPath.removeLast(3)
        }
        let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        let portPart = components.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(formattedHost)\(portPart)\(cleanPath)"
    }

    public static func safeExternalHTTPURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty else {
            return nil
        }
        return url
    }

    public static func isValidProfileName(_ name: String) -> Bool {
        guard !name.isEmpty, name.count <= 64 else { return false }
        return name.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39) || // 0-9
            (scalar.value >= 0x41 && scalar.value <= 0x5A) || // A-Z
            (scalar.value >= 0x61 && scalar.value <= 0x7A) || // a-z
            scalar == "_" || scalar == "-"
        }
    }

    /// Mirrors `sanitizeDownloadFilename` in `src/main/index.ts`.
    public static func sanitizeDownloadFilename(_ raw: String?) -> String {
        guard let raw else { return "attachment" }
        let stripped = String(raw.unicodeScalars.filter { scalar in
            let v = scalar.value
            if v <= 0x1F || v == 0x7F { return false }
            if v == 0x200E || v == 0x200F || v == 0x061C { return false }
            if (0x202A...0x202E).contains(v) || (0x2066...0x2069).contains(v) { return false }
            return true
        })
        let normalized = stripped.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: .whitespacesAndNewlines)
        let base = (normalized as NSString).lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty || base == "." || base == ".." || base.allSatisfy({ $0 == " " || $0 == "." }) {
            return "attachment"
        }
        return String(base.prefix(255))
    }

    public static func redactSecrets(_ text: String, secrets: [String] = []) -> String {
        var output = text
        for secret in secrets where secret.count >= 4 {
            output = output.replacingOccurrences(of: secret, with: "[REDACTED]")
        }
        // Mask common Bearer tokens
        if let regex = try? NSRegularExpression(pattern: "(?i)(Bearer\\s+)[A-Za-z0-9._\\-]{8,}") {
            let range = NSRange(output.startIndex..<output.endIndex, in: output)
            output = regex.stringByReplacingMatches(in: output, range: range, withTemplate: "$1[REDACTED]")
        }
        return output
    }

    /// Safe non-shell parser for `~/.hermes/.env` (or `$HERMES_HOME/.env`).
    public static func parseLocalHermesEnv(content: String) -> LocalHermesEnvInfo {
        var host = "127.0.0.1"
        var port = 8642
        var apiKey: String?

        for rawLine in content.components(separatedBy: .newlines) {
            var line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty || line.hasPrefix("#") { continue }
            if line.hasPrefix("export ") {
                line = String(line.dropFirst(7)).trimmingCharacters(in: .whitespaces)
            }
            guard let eqIdx = line.firstIndex(of: "=") else { continue }
            let key = String(line[..<eqIdx]).trimmingCharacters(in: .whitespaces)
            var value = String(line[line.index(after: eqIdx)...]).trimmingCharacters(in: .whitespaces)
            if (value.hasPrefix("\"") && value.hasSuffix("\"") && value.count >= 2) ||
               (value.hasPrefix("'") && value.hasSuffix("'") && value.count >= 2) {
                value = String(value.dropFirst().dropLast())
            } else if let commentIdx = value.firstIndex(of: "#") {
                value = String(value[..<commentIdx]).trimmingCharacters(in: .whitespaces)
            }

            switch key {
            case "API_SERVER_HOST":
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    host = (trimmed == "0.0.0.0" || trimmed == "::") ? "127.0.0.1" : trimmed
                }
            case "API_SERVER_PORT":
                if let parsed = Int(value), (1...65535).contains(parsed) {
                    port = parsed
                }
            case "API_SERVER_KEY":
                if !value.isEmpty {
                    apiKey = value
                }
            default:
                break
            }
        }

        let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        let baseURL = "http://\(formattedHost):\(port)"
        return LocalHermesEnvInfo(
            baseURL: baseURL,
            host: host,
            port: port,
            hasAPIKey: apiKey != nil,
            apiKey: apiKey
        )
    }

    public static func detectLocalHermesEnv() -> LocalHermesEnvInfo? {
        let env = ProcessInfo.processInfo.environment
        let hermesHome: String
        if let custom = env["HERMES_HOME"], !custom.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            hermesHome = custom
        } else {
            hermesHome = (NSHomeDirectory() as NSString).appendingPathComponent(".hermes")
        }
        let envPath = (hermesHome as NSString).appendingPathComponent(".env")
        guard FileManager.default.isReadableFile(atPath: envPath),
              let content = try? String(contentsOfFile: envPath, encoding: .utf8) else {
            return nil
        }
        return parseLocalHermesEnv(content: content)
    }
}
