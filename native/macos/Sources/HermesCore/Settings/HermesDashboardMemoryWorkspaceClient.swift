import Foundation

/// Gateway RPC surface for Phase 6C:
/// - Memory & Persona (`SOUL.md`, `MEMORY.md`/`USER.md` CAS editors, learning nodes CRUD, reset, profile rename/delete/describe-auto/export/import, memory provider switch + declared config + setup)
/// - Checkpoints list/prune/status (paired with `ProfileSettingsSchema` `security` section)
/// - Managed & Workspace Files browser (strict path guard, list, read, CAS write, mkdir, rename, delete, binary download)
public protocol DashboardMemoryApprovalsWorkspaceGatewayProtocol: Sendable {
    // Memory & Persona
    func getMemoryOverview(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> MemoryOverview
    func setMemoryProvider(accountId: String, baseURL: String, profile: String, provider: String, proxy: ProxyConfig) async throws -> String
    func saveMemoryFile(accountId: String, baseURL: String, profile: String, target: MemoryFileTarget, content: String, expectedContent: String?, proxy: ProxyConfig) async throws
    func getLearningNode(accountId: String, baseURL: String, profile: String, id: String, proxy: ProxyConfig) async throws -> LearningNodeContent
    func saveLearningNode(accountId: String, baseURL: String, profile: String, id: String, content: String, proxy: ProxyConfig) async throws
    func deleteLearningNode(accountId: String, baseURL: String, profile: String, id: String, proxy: ProxyConfig) async throws
    func resetMemory(accountId: String, baseURL: String, profile: String, target: MemoryResetTarget, proxy: ProxyConfig) async throws

    func getProfileSoul(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> ProfileSoulView
    func saveProfileSoul(accountId: String, baseURL: String, profile: String, content: String?, description: String?, proxy: ProxyConfig) async throws
    func renameProfile(accountId: String, baseURL: String, profile: String, newName: String, proxy: ProxyConfig) async throws -> String
    func deleteProfile(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws
    func describeProfileAuto(accountId: String, baseURL: String, profile: String, overwrite: Bool, proxy: ProxyConfig) async throws -> ProfileDescribeAutoResult
    func exportProfile(accountId: String, baseURL: String, profile: String, output: String?, proxy: ProxyConfig) async throws -> ProfileExportResult
    func importProfile(accountId: String, baseURL: String, archive: String, name: String?, proxy: ProxyConfig) async throws -> ProfileImportResult

    func getMemoryProviderConfig(accountId: String, baseURL: String, profile: String, provider: String, surface: String?, proxy: ProxyConfig) async throws -> MemoryProviderConfigView
    func saveMemoryProviderConfig(accountId: String, baseURL: String, profile: String, provider: String, values: [String: String], fields: [MemoryProviderField], surface: String?, proxy: ProxyConfig) async throws -> MemoryProviderConfigSaveResult
    func setupMemoryProvider(accountId: String, baseURL: String, profile: String, provider: String, values: [String: String]?, fields: [MemoryProviderField], proxy: ProxyConfig) async throws -> MemoryProviderSetupResult

    // Checkpoints
    func listCheckpoints(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> CheckpointsOverview
    func pruneCheckpoints(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> Int?
    func checkpointPruneStatus(accountId: String, baseURL: String, pid: Int, proxy: ProxyConfig) async throws -> CheckpointPruneStatus

    // Workspace & Managed Files
    func listWorkspaceFiles(accountId: String, baseURL: String, profile: String, path: String?, mode: WorkspaceFileMode, proxy: ProxyConfig) async throws -> WorkspaceListing
    func readWorkspaceFile(accountId: String, baseURL: String, profile: String, path: String, mode: WorkspaceFileMode, sessionId: String?, proxy: ProxyConfig) async throws -> WorkspaceTextFile
    func writeWorkspaceFile(accountId: String, baseURL: String, profile: String, path: String, content: String, mode: WorkspaceFileMode, expected: WorkspaceTextFile?, sessionId: String?, proxy: ProxyConfig) async throws -> WorkspaceTextFile?
    func createWorkspaceDir(accountId: String, baseURL: String, profile: String, path: String, mode: WorkspaceFileMode, proxy: ProxyConfig) async throws -> WorkspaceMutationResult
    func deleteWorkspaceFile(accountId: String, baseURL: String, profile: String, path: String, mode: WorkspaceFileMode, recursive: Bool, proxy: ProxyConfig) async throws -> WorkspaceMutationResult
    func renameWorkspacePath(accountId: String, baseURL: String, profile: String, path: String, newName: String, mode: WorkspaceFileMode, proxy: ProxyConfig) async throws -> WorkspaceMutationResult
    func downloadWorkspaceBinary(accountId: String, baseURL: String, profile: String, path: String, mode: WorkspaceFileMode, sessionId: String?, proxy: ProxyConfig) async throws -> WorkspaceBinaryDownload
}

extension HermesDashboardClient: DashboardMemoryApprovalsWorkspaceGatewayProtocol {
    private static let benignMemoryTokens: Set<String> = [
        "true", "false", "local", "default", "auto", "json", "text", "bool", "select", "secret", "number"
    ]

    private static func isSafeRecordKey(_ key: String) -> Bool {
        !key.isEmpty && key != "__proto__" && key != "constructor" && key != "prototype"
    }

    private static func assertMemoryWriteOk(_ res: [String: Any], fallback: String, secrets: [String] = []) throws {
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            let raw = JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let cleaned = raw.isEmpty ? "" : Self.scrubSecrets(raw, extraSecrets: secrets)
            throw HermesError(message: cleaned.isEmpty ? fallback : cleaned)
        }
    }

    private static func memoryFilePath(profile: String, target: MemoryFileTarget, profileDir: String?) -> String {
        let fileName = target == .memory ? "MEMORY.md" : "USER.md"
        if let dir = profileDir?.trimmingCharacters(in: .whitespacesAndNewlines), !dir.isEmpty {
            let cleanDir = dir.trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
            let prefix = dir.hasPrefix("/") ? "/" : ""
            return "\(prefix)\(cleanDir)/memories/\(fileName)"
        }
        return profile == "default"
            ? "~/.hermes/memories/\(fileName)"
            : "~/.hermes/profiles/\(profile)/memories/\(fileName)"
    }

    private static func isIncompleteText(_ data: [String: Any]) -> Bool {
        if JSONHelper.bool(data["truncated"]) == true { return true }
        if let byteSize = JSONHelper.int(data["byteSize"] ?? data["size"]),
           let text = data["text"] as? String,
           byteSize > text.utf8.count + 4 {
            return true
        }
        return false
    }

    private func resolveMemoryProfileContext(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig
    ) async throws -> (profileDir: String?, isSshBackend: Bool) {
        let pq = Self.profileQuery(profile)
        let profilesData: [String: Any]
        do {
            profilesData = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/profiles", proxy: proxy)
        } catch let err as HermesError where err.statusCode != 401 {
            profilesData = [:]
        }
        let cfgData: [String: Any]
        do {
            cfgData = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/config?\(pq)", proxy: proxy)
        } catch let err as HermesError where err.statusCode != 401 {
            cfgData = [:]
        }
        let match = JSONHelper.array(profilesData["profiles"]).map(JSONHelper.dict).first { JSONHelper.str($0["name"]) == profile }
        let dir = JSONHelper.str(match?["path"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let backend = JSONHelper.str(JSONHelper.dict(cfgData["terminal"])["backend"]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return (dir.isEmpty ? nil : dir, backend == "ssh")
    }

    private func fetchMemoryFile(
        accountId: String,
        baseURL: String,
        profile: String,
        target: MemoryFileTarget,
        profileDir: String?,
        proxy: ProxyConfig
    ) async throws -> String? {
        let path = Self.memoryFilePath(profile: profile, target: target, profileDir: profileDir)
        let query = Self.profileQuery(profile, extra: [URLQueryItem(name: "path", value: path)])
        do {
            let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/fs/read-text?\(query)", proxy: proxy)
            if JSONHelper.bool(data["binary"]) == true || !(data["text"] is String) || Self.isIncompleteText(data) {
                return nil
            }
            return data["text"] as? String
        } catch let err as HermesError where err.statusCode == 404 {
            return ""
        }
    }

    // MARK: - Memory & Persona Implementation

    public func getMemoryOverview(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MemoryOverview {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)

        let memStatus = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/memory?\(pq)", proxy: proxy)
        let ctx = try await resolveMemoryProfileContext(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, proxy: proxy)

        var filesEditable = !ctx.isSshBackend
        var memContent: String? = ""
        var userContent: String? = ""

        if filesEditable {
            do {
                memContent = try await fetchMemoryFile(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, target: .memory, profileDir: ctx.profileDir, proxy: proxy)
            } catch let err as HermesError where err.statusCode == 403 || err.statusCode == 503 {
                filesEditable = false
                memContent = ""
            }
            if filesEditable {
                do {
                    userContent = try await fetchMemoryFile(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, target: .user, profileDir: ctx.profileDir, proxy: proxy)
                } catch let err as HermesError where err.statusCode == 403 || err.statusCode == 503 {
                    filesEditable = false
                    userContent = ""
                }
            }
        }

        var learningError: String?
        var graph: [String: Any] = [:]
        do {
            graph = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/learning/graph?\(pq)", proxy: proxy)
            if !(graph["nodes"] is [Any]) {
                learningError = "网关返回的学习节点格式无效"
            }
        } catch let err as HermesError {
            learningError = [404, 405, 501].contains(err.statusCode)
                ? "此网关未提供学习节点接口"
                : "暂时无法读取学习节点"
        } catch {
            learningError = "暂时无法读取学习节点"
        }

        var incompleteFiles: [MemoryFileTarget] = []
        if memContent == nil { incompleteFiles.append(.memory) }
        if userContent == nil { incompleteFiles.append(.user) }

        var memoryBodyById: [String: String] = [:]
        for (idx, raw) in JSONHelper.array(graph["memory"]).enumerated() {
            let card = JSONHelper.dict(raw)
            let body = JSONHelper.str(card["body"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !body.isEmpty else { continue }
            let explicitId = JSONHelper.str(card["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !explicitId.isEmpty { memoryBodyById[explicitId] = body }
            let source = JSONHelper.str(card["source"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let fp = JSONHelper.str(card["fingerprint"]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !source.isEmpty {
                if !fp.isEmpty { memoryBodyById["memory:\(source):\(idx):\(fp)"] = body }
                memoryBodyById["memory:\(source):\(idx)"] = body
            }
        }

        let builtin = JSONHelper.dict(memStatus["builtin_files"])
        let providers = JSONHelper.array(memStatus["providers"]).compactMap { raw -> MemoryProviderInfo? in
            let row = JSONHelper.dict(raw)
            let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { return nil }
            let label = JSONHelper.str(row["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let status = JSONHelper.str(row["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let desc = JSONHelper.str(row["description"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let health = JSONHelper.str(row["health"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let err = JSONHelper.str(row["error"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return MemoryProviderInfo(
                name: name,
                label: label.isEmpty ? nil : label,
                status: status.isEmpty ? nil : status,
                configured: JSONHelper.bool(row["configured"]),
                available: JSONHelper.bool(row["available"]),
                description: desc.isEmpty ? nil : desc,
                health: health.isEmpty ? nil : health,
                error: err.isEmpty ? nil : Self.scrubSecrets(err),
                supportsSetup: JSONHelper.bool(row["supports_setup"] ?? row["supportsSetup"])
            )
        }

        let nodes = JSONHelper.array(graph["nodes"]).compactMap { raw -> LearningNodeSummary? in
            let node = JSONHelper.dict(raw)
            let nid = JSONHelper.str(node["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !nid.isEmpty else { return nil }
            let kind = JSONHelper.str(node["kind"]).isEmpty ? (JSONHelper.str(node["type"]).isEmpty ? "memory" : JSONHelper.str(node["type"])) : JSONHelper.str(node["kind"])
            let title = JSONHelper.str(node["title"]).isEmpty ? (JSONHelper.str(node["label"]).isEmpty ? nid : JSONHelper.str(node["label"])) : JSONHelper.str(node["title"])
            let summaryRaw = JSONHelper.str(node["summary"]).isEmpty ? JSONHelper.str(node["preview"]) : JSONHelper.str(node["summary"])
            let summary = summaryRaw.isEmpty ? memoryBodyById[nid] : summaryRaw
            return LearningNodeSummary(
                id: nid,
                kind: kind,
                title: title,
                summary: summary,
                content: node["content"] as? String,
                editable: JSONHelper.bool(node["editable"]) != false
            )
        }

        let active = JSONHelper.str(memStatus["active"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return MemoryOverview(
            active: active.isEmpty ? "built-in" : active,
            filesEditable: filesEditable,
            memoryBytes: JSONHelper.int(builtin["memory"]) ?? 0,
            userBytes: JSONHelper.int(builtin["user"]) ?? 0,
            memoryContent: memContent ?? "",
            userContent: userContent ?? "",
            incompleteFiles: incompleteFiles,
            learningError: learningError,
            providers: providers,
            learningNodes: nodes
        )
    }

    public func setMemoryProvider(
        accountId: String,
        baseURL: String,
        profile: String,
        provider: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> String {
        let trimmed = provider.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            let valid = trimmed.range(of: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$", options: .regularExpression) != nil
            guard valid else { throw HermesError(message: "记忆供应商无效", statusCode: 400) }
        }
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/memory/provider?\(pq)",
            method: "PUT",
            body: ["provider": trimmed],
            proxy: proxy
        )
        guard JSONHelper.bool(res["ok"]) == true else {
            throw HermesError(message: "网关未确认记忆供应商变更")
        }
        let current = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/memory?\(pq)", proxy: proxy)
        guard let activeStr = current["active"] as? String else {
            throw HermesError(message: "暂时无法确认网关上的记忆供应商，请刷新后查看")
        }
        let isBuiltin = ["built-in", "builtin", "none"].contains(activeStr)
        if (isBuiltin ? "" : activeStr) != trimmed {
            throw HermesError(message: "网关读回的记忆供应商不同，请刷新后查看")
        }
        return trimmed.isEmpty ? "built-in" : trimmed
    }

    public func saveMemoryFile(
        accountId: String,
        baseURL: String,
        profile: String,
        target: MemoryFileTarget,
        content: String,
        expectedContent: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let ctx = try await resolveMemoryProfileContext(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, proxy: proxy)
        if ctx.isSshBackend {
            throw HermesError(message: "当前 Profile 使用 SSH 远程终端后端，暂不支持直接写入本地记忆文件", statusCode: 403)
        }
        let current = try await fetchMemoryFile(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, target: target, profileDir: ctx.profileDir, proxy: proxy)
        guard let current else {
            throw HermesError(message: "无法读取完整记忆文件，请保留草稿后重新读取", statusCode: 409)
        }
        if let expectedContent, current != expectedContent {
            throw HermesError(message: "网关记忆已变动，请保留草稿后重新读取", statusCode: 409)
        }
        let path = Self.memoryFilePath(profile: effectiveProfile, target: target, profileDir: ctx.profileDir)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/fs/write-text?\(pq)",
            method: "POST",
            body: ["path": path, "content": content],
            proxy: proxy
        )
        try Self.assertMemoryWriteOk(res, fallback: "保存记忆文件失败")
    }

    public func getLearningNode(
        accountId: String,
        baseURL: String,
        profile: String,
        id nodeId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> LearningNodeContent {
        let cleanId = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, cleanId.count <= 512,
              !cleanId.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) else {
            throw HermesError(message: "记忆节点 ID 无效", statusCode: 400)
        }
        let query = Self.profileQuery(profile, extra: [URLQueryItem(name: "id", value: cleanId)])
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/learning/node?\(query)", proxy: proxy)
        guard JSONHelper.bool(res["ok"]) != false, let content = res["content"] as? String else {
            let detail = JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]).trimmingCharacters(in: .whitespacesAndNewlines)
            throw HermesError(message: detail.isEmpty ? "读取学习节点失败" : detail, statusCode: 502)
        }
        let kind = JSONHelper.str(res["kind"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let label = JSONHelper.str(res["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let returnedId = JSONHelper.str(res["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return LearningNodeContent(
            id: returnedId.isEmpty ? cleanId : returnedId,
            content: content,
            editable: JSONHelper.bool(res["editable"]),
            kind: kind.isEmpty ? nil : kind,
            label: label.isEmpty ? nil : label
        )
    }

    public func saveLearningNode(
        accountId: String,
        baseURL: String,
        profile: String,
        id nodeId: String,
        content: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let cleanId = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { throw HermesError(message: "记忆节点 ID 无效", statusCode: 400) }
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/learning/node?\(pq)",
            method: "PUT",
            body: ["id": cleanId, "content": content, "profile": effectiveProfile],
            proxy: proxy
        )
        try Self.assertMemoryWriteOk(res, fallback: "保存记忆节点失败")
    }

    public func deleteLearningNode(
        accountId: String,
        baseURL: String,
        profile: String,
        id nodeId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let cleanId = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { throw HermesError(message: "记忆节点 ID 无效", statusCode: 400) }
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/learning/node?\(pq)",
            method: "DELETE",
            body: ["id": cleanId, "profile": effectiveProfile],
            proxy: proxy
        )
        try Self.assertMemoryWriteOk(res, fallback: "删除记忆节点失败")
    }

    public func resetMemory(
        accountId: String,
        baseURL: String,
        profile: String,
        target: MemoryResetTarget,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/memory/reset?\(pq)",
            method: "POST",
            body: ["target": target.rawValue],
            proxy: proxy
        )
        try Self.assertMemoryWriteOk(res, fallback: "重置记忆失败")
    }

    public func getProfileSoul(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ProfileSoulView {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        guard HermesValidation.isValidProfileName(effectiveProfile) else {
            throw HermesValidationError.invalidProfileName
        }
        let encoded = effectiveProfile.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? effectiveProfile
        let soulData: [String: Any]
        do {
            soulData = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/profiles/\(encoded)/soul", proxy: proxy)
        } catch let err as HermesError where err.statusCode == 404 {
            soulData = ["content": ""]
        }
        let profilesData = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/profiles", proxy: proxy)
        let match = JSONHelper.array(profilesData["profiles"]).map(JSONHelper.dict).first { JSONHelper.str($0["name"]) == effectiveProfile }
        let provider = JSONHelper.str(match?["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let model = JSONHelper.str(match?["model"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ProfileSoulView(
            profile: effectiveProfile,
            content: JSONHelper.str(soulData["content"]),
            description: JSONHelper.str(match?["description"]),
            descriptionAuto: JSONHelper.bool(match?["description_auto"] ?? match?["descriptionAuto"]) ?? false,
            provider: provider.isEmpty ? nil : provider,
            model: model.isEmpty ? nil : model
        )
    }

    public func saveProfileSoul(
        accountId: String,
        baseURL: String,
        profile: String,
        content: String?,
        description: String?,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        guard HermesValidation.isValidProfileName(effectiveProfile) else {
            throw HermesValidationError.invalidProfileName
        }
        let encoded = effectiveProfile.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? effectiveProfile
        if let content {
            let res = try await dashboardRequest(
                accountId: accountId,
                baseURL: baseURL,
                path: "/api/profiles/\(encoded)/soul",
                method: "PUT",
                body: ["content": content],
                proxy: proxy
            )
            try Self.assertMemoryWriteOk(res, fallback: "保存人设内容失败")
        }
        if let description {
            let res = try await dashboardRequest(
                accountId: accountId,
                baseURL: baseURL,
                path: "/api/profiles/\(encoded)/description",
                method: "PUT",
                body: ["description": description],
                proxy: proxy
            )
            try Self.assertMemoryWriteOk(res, fallback: "保存 Profile 描述失败")
        }
    }

    public func renameProfile(
        accountId: String,
        baseURL: String,
        profile: String,
        newName: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> String {
        guard profile != "default" else {
            throw HermesError(message: "默认 Profile 不支持重命名", statusCode: 400)
        }
        guard HermesValidation.isValidProfileName(profile), HermesValidation.isValidProfileName(newName) else {
            throw HermesValidationError.invalidProfileName
        }
        let encoded = profile.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? profile
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/profiles/\(encoded)",
            method: "PATCH",
            body: ["new_name": newName],
            proxy: proxy
        )
        guard JSONHelper.bool(res["ok"]) == true else {
            throw HermesError(message: "网关未确认 Profile 改名")
        }
        let returned = JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        if !returned.isEmpty && returned != newName {
            throw HermesError(message: "网关未确认 Profile 改名")
        }
        return newName
    }

    public func deleteProfile(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        guard profile != "default" else {
            throw HermesError(message: "默认 Profile 不支持删除", statusCode: 400)
        }
        guard HermesValidation.isValidProfileName(profile) else {
            throw HermesValidationError.invalidProfileName
        }
        let encoded = profile.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? profile
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/profiles/\(encoded)",
            method: "DELETE",
            proxy: proxy
        )
        guard JSONHelper.bool(res["ok"]) == true else {
            throw HermesError(message: "网关未确认 Profile 删除")
        }
    }

    public func describeProfileAuto(
        accountId: String,
        baseURL: String,
        profile: String,
        overwrite: Bool,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ProfileDescribeAutoResult {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        guard HermesValidation.isValidProfileName(effectiveProfile) else {
            throw HermesValidationError.invalidProfileName
        }
        let encoded = effectiveProfile.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? effectiveProfile
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/profiles/\(encoded)/describe-auto",
            method: "POST",
            body: ["overwrite": overwrite],
            timeoutSeconds: 65,
            proxy: proxy
        )
        let reason = JSONHelper.str(res["reason"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ProfileDescribeAutoResult(
            ok: JSONHelper.bool(res["ok"]) != false,
            reason: reason.isEmpty ? nil : reason,
            description: JSONHelper.str(res["description"]),
            descriptionAuto: JSONHelper.bool(res["description_auto"] ?? res["descriptionAuto"]) ?? false
        )
    }

    public func exportProfile(
        accountId: String,
        baseURL: String,
        profile: String,
        output: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ProfileExportResult {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        guard HermesValidation.isValidProfileName(effectiveProfile) else {
            throw HermesValidationError.invalidProfileName
        }
        let encoded = effectiveProfile.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? effectiveProfile
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/profiles/\(encoded)/export",
            method: "POST",
            body: ["output": output ?? ""],
            timeoutSeconds: 60,
            proxy: proxy
        )
        let archive = JSONHelper.str(res["archive"] ?? res["path"] ?? res["output"])
        return ProfileExportResult(ok: JSONHelper.bool(res["ok"]) != false, archive: archive)
    }

    public func importProfile(
        accountId: String,
        baseURL: String,
        archive: String,
        name: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ProfileImportResult {
        var body: [String: Any] = ["archive": archive]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["name"] = name.trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            body["name"] = NSNull()
        }
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/profiles/import",
            method: "POST",
            body: body,
            timeoutSeconds: 60,
            proxy: proxy
        )
        let returnedName = JSONHelper.str(res["name"])
        return ProfileImportResult(
            ok: JSONHelper.bool(res["ok"]) != false,
            name: returnedName.isEmpty ? (name ?? "") : returnedName,
            path: JSONHelper.str(res["path"])
        )
    }

    public func getMemoryProviderConfig(
        accountId: String,
        baseURL: String,
        profile: String,
        provider: String,
        surface: String? = "declared",
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MemoryProviderConfigView {
        let safeProvider = try SkillsToolsMCPValidation.assertSafeSegment(provider, label: "记忆供应商")
        var extra: [URLQueryItem] = []
        if let surface, !surface.isEmpty {
            extra.append(URLQueryItem(name: "surface", value: surface))
        }
        let query = Self.profileQuery(profile, extra: extra)
        let encoded = safeProvider.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeProvider
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/memory/providers/\(encoded)/config?\(query)",
            method: "GET",
            proxy: proxy
        )
        let docsUrl = HermesValidation.safeExternalHTTPURL(JSONHelper.str(res["docs_url"] ?? res["docsUrl"]))?.absoluteString
        let fields = JSONHelper.array(res["fields"]).compactMap { raw -> MemoryProviderField? in
            let f = JSONHelper.dict(raw)
            let key = JSONHelper.str(f["key"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard Self.isSafeRecordKey(key) else { return nil }
            let rawKind = JSONHelper.str(f["kind"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let kind: MemoryProviderFieldKind
            if rawKind == "boolean" { kind = .bool }
            else if rawKind == "integer" { kind = .number }
            else { kind = MemoryProviderFieldKind(rawValue: rawKind) ?? .text }

            let valueStr: String
            if kind == .secret {
                valueStr = ""
            } else if let s = f["value"] as? String {
                valueStr = s
            } else if let b = JSONHelper.bool(f["value"]), kind == .bool {
                valueStr = b ? "true" : "false"
            } else if let n = JSONHelper.double(f["value"]) {
                valueStr = n.rounded(.towardZero) == n ? String(Int(n)) : String(n)
            } else if kind == .json, let valObj = f["value"], JSONSerialization.isValidJSONObject(valObj),
                      let data = try? JSONSerialization.data(withJSONObject: valObj),
                      let s = String(data: data, encoding: .utf8) {
                valueStr = s
            } else {
                valueStr = ""
            }

            var whenMap: [String: MemoryProviderWhenValue]?
            if let rawWhen = f["when"] as? [String: Any] {
                var parsed: [String: MemoryProviderWhenValue] = [:]
                for (wk, wv) in rawWhen where Self.isSafeRecordKey(wk) {
                    let cleanKey = wk.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let s = wv as? String {
                        parsed[cleanKey] = .string(s)
                    } else if let num = wv as? NSNumber {
                        if CFGetTypeID(num) == CFBooleanGetTypeID() {
                            parsed[cleanKey] = .bool(num.boolValue)
                        } else if num.doubleValue.isFinite {
                            parsed[cleanKey] = .number(num.doubleValue)
                        }
                    }
                }
                if !parsed.isEmpty { whenMap = parsed }
            }

            let options = JSONHelper.array(f["options"]).compactMap { rawOpt -> MemoryProviderFieldOption? in
                if let s = rawOpt as? String {
                    return MemoryProviderFieldOption(value: s, label: s)
                }
                let opt = JSONHelper.dict(rawOpt)
                let val = JSONHelper.str(opt["value"])
                let lbl = JSONHelper.str(opt["label"])
                guard !val.isEmpty || !lbl.isEmpty else { return nil }
                let desc = JSONHelper.str(opt["description"]).trimmingCharacters(in: .whitespacesAndNewlines)
                return MemoryProviderFieldOption(value: val.isEmpty ? lbl : val, label: lbl.isEmpty ? val : lbl, description: desc.isEmpty ? nil : desc)
            }

            let group = JSONHelper.str(f["group"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let info = JSONHelper.str(f["info"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let desc = JSONHelper.str(f["description"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let placeholder = JSONHelper.str(f["placeholder"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let url = HermesValidation.safeExternalHTTPURL(JSONHelper.str(f["url"]))?.absoluteString

            return MemoryProviderField(
                key: key,
                label: JSONHelper.str(f["label"]).isEmpty ? key : JSONHelper.str(f["label"]),
                kind: kind,
                value: valueStr,
                isSet: JSONHelper.bool(f["is_set"] ?? f["isSet"]) ?? false,
                group: group.isEmpty ? nil : group,
                info: info.isEmpty ? nil : info,
                inline: JSONHelper.bool(f["inline"]),
                description: desc.isEmpty ? nil : desc,
                placeholder: placeholder.isEmpty ? nil : placeholder,
                required: JSONHelper.bool(f["required"]),
                url: url,
                when: whenMap,
                minimum: JSONHelper.double(f["minimum"]),
                maximum: JSONHelper.double(f["maximum"]),
                step: JSONHelper.double(f["step"]),
                options: options
            )
        }

        var setup: MemoryProviderSetupInfo?
        if let s = res["setup"] as? [String: Any] {
            let pipDeps = JSONHelper.array(s["pip_dependencies"]).map { JSONHelper.str($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let extDeps = JSONHelper.array(s["external_dependencies"]).compactMap { raw -> String? in
                if let str = raw as? String { return str.trimmingCharacters(in: .whitespacesAndNewlines) }
                let d = JSONHelper.dict(raw)
                let n = JSONHelper.str(d["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let inst = JSONHelper.str(d["install"]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !n.isEmpty && !inst.isEmpty { return "\(n) (\(inst))" }
                return !n.isEmpty ? n : (!inst.isEmpty ? inst : nil)
            }
            let supported = JSONHelper.bool(s["supported"]) ?? (JSONHelper.bool(s["python_dependencies_declared"]) == true || !pipDeps.isEmpty || !extDeps.isEmpty)
            let installed = JSONHelper.bool(s["installed"] ?? s["dependencies_installed"])
            let command = JSONHelper.str(s["command"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let rawDetail = JSONHelper.str(s["detail"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let rawPkg = JSONHelper.str(s["package_name"] ?? s["packageName"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let pkg = !rawPkg.isEmpty ? rawPkg : pipDeps.joined(separator: ", ")
            let detail = !rawDetail.isEmpty ? rawDetail : (extDeps.isEmpty ? "" : "外部依赖：\(extDeps.joined(separator: "；"))")
            setup = MemoryProviderSetupInfo(
                supported: supported,
                installed: installed,
                command: command.isEmpty ? nil : command,
                detail: detail.isEmpty ? nil : detail,
                packageName: pkg.isEmpty ? nil : pkg
            )
        }

        let name = JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let label = JSONHelper.str(res["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return MemoryProviderConfigView(
            name: name.isEmpty ? safeProvider : name,
            label: label.isEmpty ? (name.isEmpty ? safeProvider : name) : label,
            docsUrl: docsUrl,
            fields: fields,
            setup: setup
        )
    }

    private static func encodeMemoryConfigValues(
        _ rawValues: [String: String],
        fields: [MemoryProviderField]
    ) -> (payload: [String: Any], secrets: [String]) {
        let fieldMap = Dictionary(uniqueKeysWithValues: fields.map { ($0.key, $0) })
        var payload: [String: Any] = [:]
        var secrets: [String] = []
        for (rawKey, rawVal) in rawValues where Self.isSafeRecordKey(rawKey) {
            let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
            guard Self.isSafeRecordKey(key) else { continue }
            let kind = fieldMap[key]?.kind ?? .text
            if kind == .secret && rawVal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                continue
            }
            let trimmed = rawVal.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.count >= 4 && !Self.benignMemoryTokens.contains(trimmed.lowercased()) {
                secrets.append(trimmed)
            }
            switch kind {
            case .bool:
                let lower = trimmed.lowercased()
                payload[key] = (lower == "true" || lower == "1")
            case .number:
                if let n = Double(trimmed) {
                    payload[key] = n.rounded(.towardZero) == n ? Int(n) : n
                } else if trimmed.isEmpty {
                    payload[key] = NSNull()
                } else {
                    payload[key] = rawVal
                }
            case .json:
                if let data = trimmed.data(using: .utf8),
                   let parsed = try? JSONSerialization.jsonObject(with: data) {
                    payload[key] = parsed
                } else {
                    payload[key] = rawVal
                }
            case .secret, .select, .text:
                payload[key] = rawVal
            }
        }
        return (payload, secrets)
    }

    public func saveMemoryProviderConfig(
        accountId: String,
        baseURL: String,
        profile: String,
        provider: String,
        values: [String: String],
        fields: [MemoryProviderField],
        surface: String? = "declared",
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MemoryProviderConfigSaveResult {
        let safeProvider = try SkillsToolsMCPValidation.assertSafeSegment(provider, label: "记忆供应商")
        var extra: [URLQueryItem] = []
        if let surface, !surface.isEmpty {
            extra.append(URLQueryItem(name: "surface", value: surface))
        }
        let query = Self.profileQuery(profile, extra: extra)
        let encoded = safeProvider.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeProvider
        let (payload, secrets) = Self.encodeMemoryConfigValues(values, fields: fields)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/memory/providers/\(encoded)/config?\(query)",
            method: "PUT",
            body: ["values": payload],
            proxy: proxy,
            redactSecrets: secrets
        )
        try Self.assertMemoryWriteOk(res, fallback: "保存记忆供应商配置失败", secrets: secrets)
        let msg = JSONHelper.str(res["message"])
        let active = JSONHelper.str(res["active"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return MemoryProviderConfigSaveResult(
            ok: true,
            name: JSONHelper.str(res["name"]).isEmpty ? safeProvider : JSONHelper.str(res["name"]),
            active: active.isEmpty ? nil : active,
            message: msg.isEmpty ? nil : Self.scrubSecrets(msg, extraSecrets: secrets)
        )
    }

    public func setupMemoryProvider(
        accountId: String,
        baseURL: String,
        profile: String,
        provider: String,
        values: [String: String]? = nil,
        fields: [MemoryProviderField] = [],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MemoryProviderSetupResult {
        let safeProvider = try SkillsToolsMCPValidation.assertSafeSegment(provider, label: "记忆供应商")
        let pq = Self.profileQuery(profile)
        let encoded = safeProvider.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeProvider
        var body: [String: Any] = [:]
        var secrets: [String] = []
        if let values {
            let encodedVals = Self.encodeMemoryConfigValues(values, fields: fields)
            body["values"] = encodedVals.payload
            secrets = encodedVals.secrets
        }
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/memory/providers/\(encoded)/setup?\(pq)",
            method: "POST",
            body: body,
            timeoutSeconds: 120,
            proxy: proxy,
            redactSecrets: secrets
        )
        let providerName = JSONHelper.str(res["provider"]).isEmpty ? (JSONHelper.str(res["name"]).isEmpty ? safeProvider : JSONHelper.str(res["name"])) : JSONHelper.str(res["provider"])
        let steps = JSONHelper.array(res["results"]).compactMap { raw -> MemoryProviderSetupStepResult? in
            let s = JSONHelper.dict(raw)
            let kind = JSONHelper.str(s["kind"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let stepName = JSONHelper.str(s["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let status = JSONHelper.str(s["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !kind.isEmpty || !stepName.isEmpty || !status.isEmpty else { return nil }
            let cmd = JSONHelper.str(s["command"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let out = JSONHelper.str(s["stdout"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let err = JSONHelper.str(s["stderr"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return MemoryProviderSetupStepResult(
                kind: kind.isEmpty ? "setup" : kind,
                name: stepName.isEmpty ? providerName : stepName,
                status: status.isEmpty ? "unknown" : status,
                command: cmd.isEmpty ? nil : Self.scrubSecrets(cmd, extraSecrets: secrets),
                returnCode: JSONHelper.int(s["returncode"]),
                stdout: out.isEmpty ? nil : Self.scrubSecrets(out, extraSecrets: secrets),
                stderr: err.isEmpty ? nil : Self.scrubSecrets(err, extraSecrets: secrets)
            )
        }
        let formattedSteps = steps.map { step -> String in
            var lines = ["[\(step.status)] \(step.kind) (\(step.name))\(step.command.map { ": \($0)" } ?? "")"]
            if let stdout = step.stdout { lines.append(stdout) }
            if let stderr = step.stderr { lines.append("stderr: \(stderr)") }
            return lines.joined(separator: "\n")
        }.joined(separator: "\n\n")

        let rawOutput = JSONHelper.str(res["output"])
        let output = rawOutput.isEmpty ? formattedSteps : Self.scrubSecrets(rawOutput, extraSecrets: secrets)
        let rawError = JSONHelper.str(res["error"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let failedSteps = steps.filter { $0.status == "failed" }
        let derivedError = failedSteps.compactMap { $0.stderr ?? "\($0.kind) \($0.name) failed" }.joined(separator: "\n")
        let errorText = rawError.isEmpty ? (derivedError.isEmpty ? nil : derivedError) : Self.scrubSecrets(rawError, extraSecrets: secrets)
        let ok: Bool
        if let explicit = JSONHelper.bool(res["ok"]) {
            ok = explicit && rawError.isEmpty
        } else {
            ok = rawError.isEmpty && failedSteps.isEmpty
        }
        let msg = JSONHelper.str(res["message"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return MemoryProviderSetupResult(
            ok: ok,
            name: JSONHelper.str(res["name"]).isEmpty ? providerName : JSONHelper.str(res["name"]),
            pid: JSONHelper.int(res["pid"]),
            output: output,
            message: msg.isEmpty ? nil : Self.scrubSecrets(msg, extraSecrets: secrets),
            error: errorText,
            steps: steps
        )
    }

    // MARK: - Checkpoints

    public func listCheckpoints(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> CheckpointsOverview {
        let pq = Self.profileQuery(profile)
        let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/ops/checkpoints?\(pq)", proxy: proxy)
        let sessions = JSONHelper.array(data["sessions"]).compactMap { raw -> CheckpointSessionItem? in
            let item = JSONHelper.dict(raw)
            let sid = JSONHelper.str(item["session"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !sid.isEmpty else { return nil }
            return CheckpointSessionItem(
                session: sid,
                files: JSONHelper.int(item["files"]) ?? 0,
                bytes: JSONHelper.int(item["bytes"]) ?? 0
            )
        }
        return CheckpointsOverview(sessions: sessions, totalBytes: JSONHelper.int(data["total_bytes"]) ?? 0)
    }

    public func pruneCheckpoints(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> Int? {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/ops/checkpoints/prune?\(pq)",
            method: "POST",
            body: [:],
            proxy: proxy
        )
        return JSONHelper.int(res["pid"])
    }

    public func checkpointPruneStatus(
        accountId: String,
        baseURL: String,
        pid: Int,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> CheckpointPruneStatus {
        guard pid > 0 else { throw HermesError(message: "检查点清理进程编号无效", statusCode: 400) }
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/actions/checkpoints-prune/status?lines=1", proxy: proxy)
        guard JSONHelper.int(res["pid"]) == pid else {
            return CheckpointPruneStatus(state: .unknown)
        }
        if JSONHelper.bool(res["running"]) == true {
            return CheckpointPruneStatus(state: .running)
        }
        guard let code = JSONHelper.int(res["exit_code"] ?? res["exitCode"]) else {
            return CheckpointPruneStatus(state: .unknown)
        }
        return CheckpointPruneStatus(state: code == 0 ? .complete : .failed, exitCode: code)
    }

    // MARK: - Workspace & Managed Files

    public func listWorkspaceFiles(
        accountId: String,
        baseURL: String,
        profile: String,
        path rawPath: String? = nil,
        mode: WorkspaceFileMode,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> WorkspaceListing {
        let normalizedReqPath = try WorkspacePathGuard.normalizeWorkspacePath(rawPath, allowEmpty: true)
        if mode == .managed {
            var extra: [URLQueryItem] = []
            if !normalizedReqPath.isEmpty { extra.append(URLQueryItem(name: "path", value: normalizedReqPath)) }
            let query = Self.profileQuery(profile, extra: extra)
            let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/files?\(query)", proxy: proxy)
            guard let rawEntries = data["entries"] as? [Any] else {
                throw HermesError(message: "网关返回的目录格式无效", statusCode: 502)
            }
            let entries = rawEntries.compactMap { raw -> WorkspaceFileEntry? in
                let item = JSONHelper.dict(raw)
                let name = JSONHelper.str(item["name"])
                guard !name.isEmpty else { return nil }
                return WorkspaceFileEntry(
                    name: name,
                    path: JSONHelper.str(item["path"]),
                    isDirectory: JSONHelper.bool(item["is_directory"] ?? item["isDirectory"]) == true,
                    size: JSONHelper.int(item["size"]),
                    modifiedAt: Self.stringOrNil(item["modified_at"] ?? item["mtime"])
                )
            }
            return WorkspaceListing(path: JSONHelper.str(data["path"]), parent: data["parent"] as? String, entries: entries)
        }

        let pq = Self.profileQuery(profile)
        var targetPath = normalizedReqPath
        if targetPath.isEmpty {
            let cwdRes = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/fs/default-cwd?\(pq)", proxy: proxy)
            let rawDefault = JSONHelper.str(cwdRes["path"]).isEmpty ? JSONHelper.str(cwdRes["cwd"]) : JSONHelper.str(cwdRes["path"])
            if rawDefault.isEmpty || rawDefault == "." || rawDefault == "./" {
                targetPath = "."
            } else {
                targetPath = try WorkspacePathGuard.normalizeWorkspacePath(rawDefault, allowEmpty: true)
            }
        }
        let query = Self.profileQuery(profile, extra: [URLQueryItem(name: "path", value: targetPath)])
        let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/fs/list?\(query)", proxy: proxy)
        if let errStr = data["error"] as? String, !errStr.isEmpty {
            throw HermesError(message: "无法读取目录：\(Self.scrubSecrets(errStr))")
        }
        guard let rawEntries = data["entries"] as? [Any] else {
            throw HermesError(message: "网关返回的目录格式无效", statusCode: 502)
        }
        var normalized = targetPath
        while normalized.count > 1 && normalized.hasSuffix("/") { normalized.removeLast() }
        if normalized.isEmpty { normalized = "/" }

        let computedParent: String?
        if normalized != "/", let slashIdx = normalized.lastIndex(of: "/") {
            let prefix = String(normalized[..<slashIdx])
            computedParent = prefix.isEmpty ? "/" : prefix
        } else if normalized != "." && normalized != "/" {
            computedParent = "."
        } else {
            computedParent = nil
        }

        let entries = rawEntries.compactMap { raw -> WorkspaceFileEntry? in
            let item = JSONHelper.dict(raw)
            let name = JSONHelper.str(item["name"])
            guard !name.isEmpty else { return nil }
            let isDir = JSONHelper.bool(item["is_directory"] ?? item["isDirectory"]) == true
                || JSONHelper.str(item["kind"]) == "directory"
                || JSONHelper.str(item["type"]) == "directory"
            var itemPath = JSONHelper.str(item["path"])
            if normalized == "." && itemPath.hasPrefix("./") && itemPath.count > 2 {
                itemPath = String(itemPath.dropFirst(2))
            }
            if itemPath.isEmpty {
                itemPath = normalized == "." ? name : (normalized == "/" ? "/\(name)" : "\(normalized)/\(name)")
            }
            return WorkspaceFileEntry(
                name: name,
                path: itemPath,
                isDirectory: isDir,
                size: JSONHelper.int(item["size"]),
                modifiedAt: Self.stringOrNil(item["modified_at"] ?? item["mtime"])
            )
        }
        return WorkspaceListing(path: targetPath, parent: (data["parent"] as? String) ?? computedParent, entries: entries)
    }

    public func readWorkspaceFile(
        accountId: String,
        baseURL: String,
        profile: String,
        path rawPath: String,
        mode: WorkspaceFileMode,
        sessionId: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> WorkspaceTextFile {
        let path = try WorkspacePathGuard.normalizeWorkspacePath(rawPath, allowEmpty: false)
        var extra = [URLQueryItem(name: "path", value: path)]
        if let sid = sessionId, !sid.isEmpty { extra.append(URLQueryItem(name: "session_id", value: sid)) }
        let query = Self.profileQuery(profile, extra: extra)

        if mode == .managed {
            let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/files/read?\(query)", proxy: proxy)
            let bytes = JSONHelper.int(data["size"]) ?? 0
            let mimeType = JSONHelper.str(data["mime_type"])
            let decoded = try Self.decodeManagedDataURL(data, fullRequired: false)
            let previewData = decoded.data.prefix(WorkspacePathGuard.maxManagedTextBytes)
            let truncated = JSONHelper.bool(data["truncated"]) == true
                || decoded.data.count > previewData.count
                || (JSONHelper.int(data["size"]).map { $0 != previewData.count } ?? false)
            var isBinary = previewData.contains(0)
            var text = ""
            if !isBinary {
                if let str = String(data: previewData, encoding: .utf8) {
                    text = str
                } else {
                    isBinary = true
                }
            }
            let returnedPath = JSONHelper.str(data["path"])
            return WorkspaceTextFile(
                path: returnedPath.isEmpty ? path : returnedPath,
                text: text,
                binary: isBinary,
                byteSize: bytes,
                language: "text",
                mimeType: mimeType.isEmpty ? decoded.mimeType : mimeType,
                truncated: truncated
            )
        }

        let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/fs/read-text?\(query)", proxy: proxy)
        guard (data["text"] is String) || JSONHelper.bool(data["binary"]) == true else {
            throw HermesError(message: "网关返回的文件格式无效", statusCode: 502)
        }
        let returnedPath = JSONHelper.str(data["path"])
        let lang = JSONHelper.str(data["language"])
        let mime = JSONHelper.str(data["mimeType"])
        return WorkspaceTextFile(
            path: returnedPath.isEmpty ? path : returnedPath,
            text: JSONHelper.str(data["text"]),
            binary: JSONHelper.bool(data["binary"]) == true,
            byteSize: JSONHelper.int(data["byteSize"]) ?? 0,
            language: lang.isEmpty ? "text" : lang,
            mimeType: mime.isEmpty ? "text/plain" : mime,
            truncated: Self.isIncompleteText(data)
        )
    }

    public func writeWorkspaceFile(
        accountId: String,
        baseURL: String,
        profile: String,
        path rawPath: String,
        content: String,
        mode: WorkspaceFileMode,
        expected: WorkspaceTextFile? = nil,
        sessionId: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> WorkspaceTextFile? {
        let path = try WorkspacePathGuard.normalizeWorkspacePath(rawPath, allowEmpty: false)
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)

        if let expected {
            let current = try await readWorkspaceFile(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, path: path, mode: mode, sessionId: sessionId, proxy: proxy)
            if current.path != expected.path || current.binary || current.truncated || current.text.contains("\u{FFFD}") {
                throw HermesError(message: "文件已变更或无法安全编辑，请重新打开文件", statusCode: 409)
            }
            if current.text == content { return current }
            if current.text != expected.text {
                throw HermesError(message: "文件在网关上已有新修改，请重新打开并合并内容", statusCode: 409)
            }
        }

        if mode == .managed {
            guard expected != nil else {
                throw HermesError(message: "请先读取托管文件再编辑", statusCode: 400)
            }
            let utf8Data = Data(content.utf8)
            guard utf8Data.count <= WorkspacePathGuard.maxManagedTextBytes else {
                throw HermesError(message: "内容超过托管编辑大小上限", statusCode: 413)
            }
            var body: [String: Any] = [
                "path": path,
                "profile": effectiveProfile,
                "data_url": "data:text/plain;base64,\(utf8Data.base64EncodedString())",
                "overwrite": true
            ]
            if let sid = sessionId, !sid.isEmpty { body["session_id"] = sid }
            let written = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/files/upload?\(pq)", method: "POST", body: body, proxy: proxy)
            try Self.assertMemoryWriteOk(written, fallback: "网关未保存文件")
        } else {
            var body: [String: Any] = ["path": path, "content": content]
            if let sid = sessionId, !sid.isEmpty { body["session_id"] = sid }
            let written = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/fs/write-text?\(pq)", method: "POST", body: body, proxy: proxy)
            try Self.assertMemoryWriteOk(written, fallback: "网关未保存文件")
        }

        guard let expected else { return nil }
        let verified = try? await readWorkspaceFile(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, path: path, mode: mode, sessionId: sessionId, proxy: proxy)
        guard let verified, verified.text == content, verified.path == expected.path, !verified.binary, !verified.truncated else {
            throw HermesError(message: "网关已接收保存请求，回读未能确认。请重新打开文件核对。", statusCode: 409)
        }
        return verified
    }

    public func createWorkspaceDir(
        accountId: String,
        baseURL: String,
        profile: String,
        path rawPath: String,
        mode: WorkspaceFileMode,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> WorkspaceMutationResult {
        let path = try WorkspacePathGuard.normalizeWorkspacePath(rawPath, allowEmpty: false)
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/files/mkdir?\(pq)", method: "POST", body: ["path": path], proxy: proxy)
        try Self.assertMemoryWriteOk(res, fallback: "创建目录失败")
        let returned = JSONHelper.str(res["path"])
        return WorkspaceMutationResult(ok: true, path: returned.isEmpty ? path : returned)
    }

    public func deleteWorkspaceFile(
        accountId: String,
        baseURL: String,
        profile: String,
        path rawPath: String,
        mode: WorkspaceFileMode,
        recursive: Bool = false,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> WorkspaceMutationResult {
        let path = try WorkspacePathGuard.normalizeWorkspacePath(rawPath, allowEmpty: false)
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/files?\(pq)",
            method: "DELETE",
            body: ["path": path, "recursive": recursive],
            proxy: proxy
        )
        try Self.assertMemoryWriteOk(res, fallback: "删除路径失败")
        let returned = JSONHelper.str(res["path"])
        return WorkspaceMutationResult(ok: true, path: returned.isEmpty ? path : returned)
    }

    public func renameWorkspacePath(
        accountId: String,
        baseURL: String,
        profile: String,
        path rawPath: String,
        newName: String,
        mode: WorkspaceFileMode,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> WorkspaceMutationResult {
        guard mode != .managed else {
            throw HermesError(message: "网关托管文件暂不支持重命名", statusCode: 400)
        }
        let path = try WorkspacePathGuard.normalizeWorkspacePath(rawPath, allowEmpty: false)
        let safeName = try WorkspacePathGuard.validateRenameBasename(newName)
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/fs/rename?\(pq)",
            method: "POST",
            body: ["path": path, "name": safeName],
            proxy: proxy
        )
        try Self.assertMemoryWriteOk(res, fallback: "重命名失败")
        let returned = JSONHelper.str(res["path"])
        return WorkspaceMutationResult(ok: true, path: returned.isEmpty ? path : returned)
    }

    public func downloadWorkspaceBinary(
        accountId: String,
        baseURL: String,
        profile: String,
        path rawPath: String,
        mode: WorkspaceFileMode,
        sessionId: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> WorkspaceBinaryDownload {
        let path = try WorkspacePathGuard.normalizeWorkspacePath(rawPath, allowEmpty: false)
        var extra = [URLQueryItem(name: "path", value: path)]
        if let sid = sessionId, !sid.isEmpty { extra.append(URLQueryItem(name: "session_id", value: sid)) }
        let query = Self.profileQuery(profile, extra: extra)
        let fallbackFilename = HermesValidation.sanitizeDownloadFilename(path.split(separator: "/").last.map(String.init))

        if mode == .managed {
            do {
                let (data, ct, suggested) = try await dashboardBinaryRequest(accountId: accountId, baseURL: baseURL, path: "/api/files/download?\(query)", timeoutSeconds: 60, proxy: proxy)
                guard data.count <= WorkspacePathGuard.maxDownloadBytes else {
                    throw HermesError(message: "附件超过 100 MB 大小上限", statusCode: 413)
                }
                return WorkspaceBinaryDownload(
                    data: data,
                    mimeType: ct ?? "application/octet-stream",
                    filename: HermesValidation.sanitizeDownloadFilename(suggested ?? fallbackFilename)
                )
            } catch let err as HermesError where [404, 405, 501].contains(err.statusCode) {
                let json = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/files/read?\(query)", proxy: proxy)
                let decoded = try Self.decodeManagedDataURL(json, fullRequired: true)
                return WorkspaceBinaryDownload(data: decoded.data, mimeType: decoded.mimeType, filename: fallbackFilename)
            }
        }

        let (data, ct, suggested) = try await dashboardBinaryRequest(accountId: accountId, baseURL: baseURL, path: "/api/fs/download?\(query)", timeoutSeconds: 60, proxy: proxy)
        guard data.count <= WorkspacePathGuard.maxDownloadBytes else {
            throw HermesError(message: "附件超过 100 MB 大小上限", statusCode: 413)
        }
        return WorkspaceBinaryDownload(
            data: data,
            mimeType: ct ?? "application/octet-stream",
            filename: HermesValidation.sanitizeDownloadFilename(suggested ?? fallbackFilename)
        )
    }

    private static func decodeManagedDataURL(_ json: [String: Any], fullRequired: Bool) throws -> (data: Data, mimeType: String) {
        let dataUrl = JSONHelper.str(json["data_url"])
        guard let comma = dataUrl.firstIndex(of: ",") else {
            throw HermesError(message: "网关返回的文件格式无效", statusCode: 502)
        }
        let header = String(dataUrl[..<comma])
        guard header.lowercased().hasPrefix("data:"), header.lowercased().hasSuffix(";base64") else {
            throw HermesError(message: "网关返回的文件格式无效", statusCode: 502)
        }
        let base64 = String(dataUrl[dataUrl.index(after: comma)...])
        guard let decoded = Data(base64Encoded: base64) else {
            throw HermesError(message: "网关返回的文件格式无效", statusCode: 502)
        }
        let reportedSize = JSONHelper.int(json["size"])
        if (reportedSize ?? 0) > WorkspacePathGuard.maxDownloadBytes || decoded.count > WorkspacePathGuard.maxDownloadBytes {
            throw HermesError(message: "附件超过 100 MB 大小上限", statusCode: 413)
        }
        if fullRequired && (JSONHelper.bool(json["truncated"]) == true || (reportedSize != nil && reportedSize != decoded.count)) {
            throw HermesError(message: "网关返回的文件内容不完整，请重新下载", statusCode: 502)
        }
        let mimeRaw = JSONHelper.str(json["mime_type"])
        let mime = mimeRaw.isEmpty ? String(header.dropFirst(5).dropLast(7)) : mimeRaw
        return (decoded, mime.isEmpty ? "application/octet-stream" : mime)
    }

    private static func stringOrNil(_ value: Any?) -> String? {
        if let s = value as? String, !s.isEmpty { return s }
        if let n = value as? NSNumber { return n.stringValue }
        return nil
    }
}
