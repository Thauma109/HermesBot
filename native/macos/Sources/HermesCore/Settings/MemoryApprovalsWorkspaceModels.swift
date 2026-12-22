import Foundation

// MARK: - Workspace Path Security Guard (Mirrors Electron normalizeWorkspacePath & validateRenameBasename)

public enum WorkspacePathGuard {
    public static let maxManagedTextBytes = 512 * 1024
    public static let maxDownloadBytes = 100 * 1024 * 1024

    public static func normalizeWorkspacePath(_ rawPath: String?, allowEmpty: Bool = false) throws -> String {
        guard let rawPath, !rawPath.isEmpty else {
            if allowEmpty { return "" }
            throw HermesError(message: "文件路径不能为空", statusCode: 400)
        }
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if allowEmpty { return "" }
            throw HermesError(message: "文件路径不能为空", statusCode: 400)
        }
        if rawPath.count > 4096 {
            throw HermesError(message: "工作区文件路径过长", statusCode: 400)
        }
        if containsControlOrBackslash(rawPath) || containsForbiddenPercentEncoding(trimmed) {
            throw HermesError(message: "工作区文件路径包含非法字符", statusCode: 400)
        }
        guard let decoded = decodePercentSequences(trimmed) else {
            throw HermesError(message: "工作区文件路径无效", statusCode: 400)
        }
        if containsControlOrBackslash(decoded)
            || containsAnyPercentEncoding(decoded)
            || decoded.hasPrefix("//")
            || hasURIScheme(decoded) {
            throw HermesError(message: "工作区文件路径包含非法字符或协议", statusCode: 400)
        }

        let normalized = allowEmpty && rawPath.count > 1 ? stripTrailingSlashes(rawPath) : rawPath
        let normalizedTrimmed = allowEmpty && trimmed.count > 1 ? stripTrailingSlashes(trimmed) : trimmed
        let normalizedDecoded = allowEmpty && decoded.count > 1 ? stripTrailingSlashes(decoded) : decoded

        if !allowEmpty {
            let candidates = [normalized, trimmed, decoded]
            if candidates.contains(where: { $0 == "/" || $0.hasSuffix("/") }) {
                throw HermesError(message: "工作区文件路径不能为目录", statusCode: 400)
            }
        }

        if hasInvalidSegments(normalized) || hasInvalidSegments(normalizedTrimmed) || hasInvalidSegments(normalizedDecoded) {
            throw HermesError(message: "工作区文件路径不能包含无效目录段", statusCode: 400)
        }
        return normalized
    }

    public static func validateRenameBasename(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 255 else {
            throw HermesError(message: "新文件名无效", statusCode: 400)
        }
        if trimmed == "." || trimmed == ".." || trimmed.contains("/") || trimmed.contains("\\") || containsControlOrBackslash(trimmed) {
            throw HermesError(message: "新文件名无效", statusCode: 400)
        }
        return trimmed
    }

    private static func containsControlOrBackslash(_ s: String) -> Bool {
        s.unicodeScalars.contains { $0.value <= 0x1F || $0.value == 0x7F || $0 == "\\" }
    }

    private static func containsForbiddenPercentEncoding(_ s: String) -> Bool {
        let lower = s.lowercased()
        return lower.contains("%25") || lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") || lower.contains("%00")
    }

    private static func containsAnyPercentEncoding(_ s: String) -> Bool {
        s.range(of: "%[0-9a-fA-F]{2}", options: .regularExpression) != nil
    }

    private static func decodePercentSequences(_ s: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: "(?:%[0-9a-fA-F]{2})+") else { return s }
        let ns = s as NSString
        let matches = regex.matches(in: s, range: NSRange(location: 0, length: ns.length))
        if matches.isEmpty { return s }
        var out = ""
        var cursor = 0
        for m in matches {
            if m.range.location > cursor {
                out += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
            }
            let encoded = ns.substring(with: m.range)
            guard let decoded = encoded.removingPercentEncoding else { return nil }
            out += decoded
            cursor = m.range.location + m.range.length
        }
        if cursor < ns.length {
            out += ns.substring(from: cursor)
        }
        return out
    }

    private static func hasURIScheme(_ s: String) -> Bool {
        s.range(of: "^[a-zA-Z][a-zA-Z0-9+.-]*:", options: .regularExpression) != nil
    }

    private static func stripTrailingSlashes(_ s: String) -> String {
        var result = s
        while result.count > 1 && result.hasSuffix("/") {
            result.removeLast()
        }
        return result
    }

    private static func hasInvalidSegments(_ candidate: String) -> Bool {
        if candidate == "/" { return false }
        let body = candidate.hasPrefix("/") ? String(candidate.dropFirst()) : candidate
        let parts = body.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        return parts.contains { part in
            let clean = part.trimmingCharacters(in: .whitespacesAndNewlines)
            return part.isEmpty || clean.isEmpty || part == "." || part == ".." || clean == "." || clean == ".."
        }
    }
}

/// Atomic file writer matching Electron `.hermes-<uuid>.part` + atomic rename semantics.
public enum WorkspaceFileAtomicWriter {
    public static func writeAtomically(data: Data, to destination: URL) throws {
        let dir = destination.deletingLastPathComponent()
        let tempURL = dir.appendingPathComponent(".hermes-\(UUID().uuidString).part")
        let fm = FileManager.default
        do {
            try data.write(to: tempURL, options: [])
            try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tempURL.path)
            if fm.fileExists(atPath: destination.path) {
                _ = try fm.replaceItemAt(destination, withItemAt: tempURL)
            } else {
                try fm.moveItem(at: tempURL, to: destination)
            }
        } catch {
            try? fm.removeItem(at: tempURL)
            throw error
        }
    }
}

// MARK: - Memory & Persona Models

public struct MemoryProviderInfo: Identifiable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let label: String?
    public let status: String?
    public let configured: Bool?
    public let available: Bool?
    public let description: String?
    public let health: String?
    public let error: String?
    public let supportsSetup: Bool?

    public init(
        name: String,
        label: String? = nil,
        status: String? = nil,
        configured: Bool? = nil,
        available: Bool? = nil,
        description: String? = nil,
        health: String? = nil,
        error: String? = nil,
        supportsSetup: Bool? = nil
    ) {
        self.name = name
        self.label = label
        self.status = status
        self.configured = configured
        self.available = available
        self.description = description
        self.health = health
        self.error = error
        self.supportsSetup = supportsSetup
    }
}

public struct LearningNodeSummary: Identifiable, Equatable, Sendable {
    public let id: String
    public let kind: String
    public let title: String
    public let summary: String?
    public let content: String?
    public let editable: Bool

    public init(id: String, kind: String, title: String, summary: String? = nil, content: String? = nil, editable: Bool = true) {
        self.id = id
        self.kind = kind
        self.title = title
        self.summary = summary
        self.content = content
        self.editable = editable
    }
}

public struct LearningNodeContent: Equatable, Sendable {
    public let id: String
    public let content: String
    public let editable: Bool?
    public let kind: String?
    public let label: String?

    public init(id: String, content: String, editable: Bool? = nil, kind: String? = nil, label: String? = nil) {
        self.id = id
        self.content = content
        self.editable = editable
        self.kind = kind
        self.label = label
    }
}

public enum MemoryFileTarget: String, Equatable, Sendable {
    case memory
    case user
}

public enum MemoryResetTarget: String, Equatable, Sendable {
    case all
    case memory
    case user
}

public struct MemoryOverview: Equatable, Sendable {
    public let active: String
    public let filesEditable: Bool
    public let memoryBytes: Int
    public let userBytes: Int
    public let memoryContent: String
    public let userContent: String
    public let incompleteFiles: [MemoryFileTarget]
    public let learningError: String?
    public let providers: [MemoryProviderInfo]
    public let learningNodes: [LearningNodeSummary]

    public init(
        active: String,
        filesEditable: Bool,
        memoryBytes: Int,
        userBytes: Int,
        memoryContent: String,
        userContent: String,
        incompleteFiles: [MemoryFileTarget] = [],
        learningError: String? = nil,
        providers: [MemoryProviderInfo] = [],
        learningNodes: [LearningNodeSummary] = []
    ) {
        self.active = active
        self.filesEditable = filesEditable
        self.memoryBytes = memoryBytes
        self.userBytes = userBytes
        self.memoryContent = memoryContent
        self.userContent = userContent
        self.incompleteFiles = incompleteFiles
        self.learningError = learningError
        self.providers = providers
        self.learningNodes = learningNodes
    }
}

public struct ProfileSoulView: Equatable, Sendable {
    public let profile: String
    public let content: String
    public let description: String
    public let descriptionAuto: Bool
    public let provider: String?
    public let model: String?

    public init(
        profile: String,
        content: String,
        description: String = "",
        descriptionAuto: Bool = false,
        provider: String? = nil,
        model: String? = nil
    ) {
        self.profile = profile
        self.content = content
        self.description = description
        self.descriptionAuto = descriptionAuto
        self.provider = provider
        self.model = model
    }
}

public struct ProfileDescribeAutoResult: Equatable, Sendable {
    public let ok: Bool
    public let reason: String?
    public let description: String
    public let descriptionAuto: Bool

    public init(ok: Bool, reason: String? = nil, description: String, descriptionAuto: Bool) {
        self.ok = ok
        self.reason = reason
        self.description = description
        self.descriptionAuto = descriptionAuto
    }
}

public struct ProfileExportResult: Equatable, Sendable {
    public let ok: Bool
    public let archive: String

    public init(ok: Bool, archive: String) {
        self.ok = ok
        self.archive = archive
    }
}

public struct ProfileImportResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let path: String

    public init(ok: Bool, name: String, path: String) {
        self.ok = ok
        self.name = name
        self.path = path
    }
}

public enum MemoryProviderFieldKind: String, Equatable, Sendable {
    case bool
    case json
    case number
    case secret
    case select
    case text
}

public enum MemoryProviderWhenValue: Equatable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)

    public func matches(rawValue: String) -> Bool {
        let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        switch self {
        case .string(let expected):
            return trimmed == expected
        case .bool(let expected):
            let lower = trimmed.lowercased()
            if expected { return lower == "true" || lower == "1" }
            return lower == "false" || lower == "0" || lower.isEmpty
        case .number(let expected):
            guard let parsed = Double(trimmed) else { return false }
            return abs(parsed - expected) < 1e-9
        }
    }
}

public struct MemoryProviderFieldOption: Identifiable, Equatable, Sendable {
    public var id: String { value }
    public let value: String
    public let label: String
    public let description: String?

    public init(value: String, label: String, description: String? = nil) {
        self.value = value
        self.label = label
        self.description = description
    }
}

public struct MemoryProviderField: Identifiable, Equatable, Sendable {
    public var id: String { key }
    public let key: String
    public let label: String
    public let kind: MemoryProviderFieldKind
    public let value: String
    public let isSet: Bool
    public let group: String?
    public let info: String?
    public let inline: Bool?
    public let description: String?
    public let placeholder: String?
    public let required: Bool?
    public let url: String?
    public let when: [String: MemoryProviderWhenValue]?
    public let minimum: Double?
    public let maximum: Double?
    public let step: Double?
    public let options: [MemoryProviderFieldOption]

    public init(
        key: String,
        label: String,
        kind: MemoryProviderFieldKind,
        value: String = "",
        isSet: Bool = false,
        group: String? = nil,
        info: String? = nil,
        inline: Bool? = nil,
        description: String? = nil,
        placeholder: String? = nil,
        required: Bool? = nil,
        url: String? = nil,
        when: [String: MemoryProviderWhenValue]? = nil,
        minimum: Double? = nil,
        maximum: Double? = nil,
        step: Double? = nil,
        options: [MemoryProviderFieldOption] = []
    ) {
        self.key = key
        self.label = label
        self.kind = kind
        self.value = value
        self.isSet = isSet
        self.group = group
        self.info = info
        self.inline = inline
        self.description = description
        self.placeholder = placeholder
        self.required = required
        self.url = url
        self.when = when
        self.minimum = minimum
        self.maximum = maximum
        self.step = step
        self.options = options
    }

    /// Evaluates `when` conditional visibility against current draft values.
    public func isVisible(given values: [String: String]) -> Bool {
        guard let when, !when.isEmpty else { return true }
        for (depKey, expected) in when {
            let current = values[depKey] ?? ""
            if !expected.matches(rawValue: current) {
                return false
            }
        }
        return true
    }
}

public struct MemoryProviderSetupInfo: Equatable, Sendable {
    public let supported: Bool
    public let installed: Bool?
    public let command: String?
    public let detail: String?
    public let packageName: String?

    public init(supported: Bool, installed: Bool? = nil, command: String? = nil, detail: String? = nil, packageName: String? = nil) {
        self.supported = supported
        self.installed = installed
        self.command = command
        self.detail = detail
        self.packageName = packageName
    }
}

public struct MemoryProviderConfigView: Equatable, Sendable {
    public let name: String
    public let label: String
    public let docsUrl: String?
    public let fields: [MemoryProviderField]
    public let setup: MemoryProviderSetupInfo?

    public init(name: String, label: String, docsUrl: String? = nil, fields: [MemoryProviderField] = [], setup: MemoryProviderSetupInfo? = nil) {
        self.name = name
        self.label = label
        self.docsUrl = docsUrl
        self.fields = fields
        self.setup = setup
    }
}

public struct MemoryProviderConfigSaveResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let active: String?
    public let message: String?

    public init(ok: Bool = true, name: String, active: String? = nil, message: String? = nil) {
        self.ok = ok
        self.name = name
        self.active = active
        self.message = message
    }
}

public struct MemoryProviderSetupStepResult: Identifiable, Equatable, Sendable {
    public let id: String
    public let kind: String
    public let name: String
    public let status: String
    public let command: String?
    public let returnCode: Int?
    public let stdout: String?
    public let stderr: String?

    public init(
        kind: String,
        name: String,
        status: String,
        command: String? = nil,
        returnCode: Int? = nil,
        stdout: String? = nil,
        stderr: String? = nil
    ) {
        self.id = "\(kind):\(name):\(status):\(command ?? "")"
        self.kind = kind
        self.name = name
        self.status = status
        self.command = command
        self.returnCode = returnCode
        self.stdout = stdout
        self.stderr = stderr
    }
}

public struct MemoryProviderSetupResult: Equatable, Sendable {
    public let ok: Bool
    public let name: String
    public let pid: Int?
    public let output: String
    public let message: String?
    public let error: String?
    public let steps: [MemoryProviderSetupStepResult]

    public init(
        ok: Bool,
        name: String,
        pid: Int? = nil,
        output: String = "",
        message: String? = nil,
        error: String? = nil,
        steps: [MemoryProviderSetupStepResult] = []
    ) {
        self.ok = ok
        self.name = name
        self.pid = pid
        self.output = output
        self.message = message
        self.error = error
        self.steps = steps
    }
}

// MARK: - Checkpoints Models

public struct CheckpointSessionItem: Identifiable, Equatable, Sendable {
    public var id: String { session }
    public let session: String
    public let files: Int
    public let bytes: Int

    public init(session: String, files: Int, bytes: Int) {
        self.session = session
        self.files = files
        self.bytes = bytes
    }
}

public struct CheckpointsOverview: Equatable, Sendable {
    public let sessions: [CheckpointSessionItem]
    public let totalBytes: Int

    public init(sessions: [CheckpointSessionItem] = [], totalBytes: Int = 0) {
        self.sessions = sessions
        self.totalBytes = totalBytes
    }
}

public enum CheckpointPruneState: String, Equatable, Sendable {
    case running
    case complete
    case failed
    case unknown
}

public struct CheckpointPruneStatus: Equatable, Sendable {
    public let state: CheckpointPruneState
    public let exitCode: Int?

    public init(state: CheckpointPruneState, exitCode: Int? = nil) {
        self.state = state
        self.exitCode = exitCode
    }
}

// MARK: - Workspace & Managed Files Models

public enum WorkspaceFileMode: String, CaseIterable, Identifiable, Equatable, Sendable {
    case workspace
    case managed

    public var id: String { rawValue }
}

public struct WorkspaceFileEntry: Identifiable, Equatable, Sendable {
    public var id: String { path }
    public let name: String
    public let path: String
    public let isDirectory: Bool
    public let size: Int?
    public let modifiedAt: String?

    public init(name: String, path: String, isDirectory: Bool, size: Int? = nil, modifiedAt: String? = nil) {
        self.name = name
        self.path = path
        self.isDirectory = isDirectory
        self.size = size
        self.modifiedAt = modifiedAt
    }
}

public struct WorkspaceListing: Equatable, Sendable {
    public let path: String
    public let parent: String?
    public let entries: [WorkspaceFileEntry]

    public init(path: String, parent: String? = nil, entries: [WorkspaceFileEntry] = []) {
        self.path = path
        self.parent = parent
        self.entries = entries
    }
}

public struct WorkspaceTextFile: Equatable, Sendable {
    public let path: String
    public let text: String
    public let binary: Bool
    public let byteSize: Int
    public let language: String
    public let mimeType: String
    public let truncated: Bool

    public init(
        path: String,
        text: String,
        binary: Bool = false,
        byteSize: Int = 0,
        language: String = "text",
        mimeType: String = "text/plain",
        truncated: Bool = false
    ) {
        self.path = path
        self.text = text
        self.binary = binary
        self.byteSize = byteSize
        self.language = language
        self.mimeType = mimeType
        self.truncated = truncated
    }
}

public struct WorkspaceMutationResult: Equatable, Sendable {
    public let ok: Bool
    public let path: String

    public init(ok: Bool = true, path: String) {
        self.ok = ok
        self.path = path
    }
}

public struct WorkspaceBinaryDownload: Equatable, Sendable {
    public let data: Data
    public let mimeType: String
    public let filename: String

    public init(data: Data, mimeType: String, filename: String) {
        self.data = data
        self.mimeType = mimeType
        self.filename = filename
    }
}
