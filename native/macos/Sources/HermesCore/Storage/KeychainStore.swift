import Foundation
import Security

public struct DashboardCredential: Codable, Equatable, Sendable {
    public var provider: String
    public var refreshToken: String
    public var profile: String
    public var user: String?

    public init(provider: String, refreshToken: String, profile: String, user: String? = nil) {
        self.provider = provider
        self.refreshToken = refreshToken
        self.profile = profile
        self.user = user
    }
}

public enum KeychainError: LocalizedError, Sendable {
    case writeFailed(OSStatus)
    case readFailed(OSStatus)
    case encodingFailed

    public var errorDescription: String? {
        switch self {
        case .writeFailed(let status):
            return "macOS 钥匙串保存凭据失败 (OSStatus \(status))，已拒绝明文存储"
        case .readFailed(let status):
            return "macOS 钥匙串读取凭据失败 (OSStatus \(status))"
        case .encodingFailed:
            return "凭据序列化失败"
        }
    }
}

/// Fail-closed macOS Keychain credential store.
/// Raw API keys and Dashboard refresh tokens never touch plain workspace files.
public final class KeychainStore: Sendable {
    public static let shared = KeychainStore()
    private let service: String

    public init(service: String = "com.thauma109.hermesbot.native") {
        self.service = service
    }

    public func saveAPIKey(_ key: String, for accountId: String) throws {
        guard let data = key.data(using: .utf8) else { throw KeychainError.encodingFailed }
        try save(data: data, key: "api-key:\(accountId)")
    }

    public func loadAPIKey(for accountId: String) throws -> String? {
        guard let data = try load(key: "api-key:\(accountId)") else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public func deleteAPIKey(for accountId: String) {
        delete(key: "api-key:\(accountId)")
    }

    public func saveDashboardCredential(_ credential: DashboardCredential, for accountId: String) throws {
        let data = try JSONEncoder().encode(credential)
        try save(data: data, key: "dashboard-cred:\(accountId)")
    }

    public func loadDashboardCredential(for accountId: String) throws -> DashboardCredential? {
        guard let data = try load(key: "dashboard-cred:\(accountId)") else { return nil }
        return try JSONDecoder().decode(DashboardCredential.self, from: data)
    }

    public func deleteDashboardCredential(for accountId: String) {
        delete(key: "dashboard-cred:\(accountId)")
    }

    public func deleteAllCredentials(for accountId: String) {
        deleteAPIKey(for: accountId)
        deleteDashboardCredential(for: accountId)
    }

    private func save(data: Data, key: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }
        if updateStatus == errSecItemNotFound {
            var createQuery = query
            createQuery[kSecValueData as String] = data
            createQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
            let addStatus = SecItemAdd(createQuery as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                throw KeychainError.writeFailed(addStatus)
            }
            return
        }
        throw KeychainError.writeFailed(updateStatus)
    }

    private func load(key: String) throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw KeychainError.readFailed(status)
        }
        return result as? Data
    }

    private func delete(key: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
        SecItemDelete(query as CFDictionary)
    }
}

// MARK: - Atomic Workspace Persistence (Metadata + History, Never Plaintext Secrets)

public struct PersistedWorkspace: Codable, Sendable {
    public var schemaVersion: Int
    public var accounts: [AccountRecord]
    public var bots: [BotProfile]
    public var selectedBotId: String?
    public var messagesByScope: [String: [ChatMessage]]
    public var sessionsByBot: [String: [SessionSummary]]
    public var preferences: AppPreferences

    public init(
        schemaVersion: Int = 1,
        accounts: [AccountRecord] = [],
        bots: [BotProfile] = [],
        selectedBotId: String? = nil,
        messagesByScope: [String: [ChatMessage]] = [:],
        sessionsByBot: [String: [SessionSummary]] = [:],
        preferences: AppPreferences = AppPreferences()
    ) {
        self.schemaVersion = schemaVersion
        self.accounts = accounts
        self.bots = bots
        self.selectedBotId = selectedBotId
        self.messagesByScope = messagesByScope
        self.sessionsByBot = sessionsByBot
        self.preferences = preferences
    }
}

public actor WorkspacePersistence {
    private let fileURL: URL
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    public init(directoryURL: URL? = nil) {
        let baseDir: URL
        if let directoryURL {
            baseDir = directoryURL
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
            baseDir = appSupport.appendingPathComponent("Hermes Bot Native", isDirectory: true)
        }
        self.fileURL = baseDir.appendingPathComponent("workspace.json")
        self.encoder = JSONEncoder()
        self.encoder.dateEncodingStrategy = .millisecondsSince1970
        self.encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        self.decoder = JSONDecoder()
        self.decoder.dateDecodingStrategy = .millisecondsSince1970
    }

    public func load() -> PersistedWorkspace {
        guard FileManager.default.fileExists(atPath: fileURL.path),
              let data = try? Data(contentsOf: fileURL),
              let decoded = try? decoder.decode(PersistedWorkspace.self, from: data) else {
            return PersistedWorkspace()
        }
        return decoded
    }

    public func save(_ workspace: PersistedWorkspace) throws {
        let dir = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let data = try encoder.encode(workspace)
        let tempURL = dir.appendingPathComponent(".workspace-\(UUID().uuidString).tmp")
        try data.write(to: tempURL, options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tempURL.path)
        if FileManager.default.fileExists(atPath: fileURL.path) {
            _ = try FileManager.default.replaceItemAt(fileURL, withItemAt: tempURL)
        } else {
            try FileManager.default.moveItem(at: tempURL, to: fileURL)
        }
    }
}
