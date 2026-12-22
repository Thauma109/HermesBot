import Foundation

/// Gateway RPC surface for Phase 6B:
/// - Skills CRUD, locking, SKILL.md editing, Skills Hub (sources, official, search, preview, scan, install/uninstall/update, action status polling)
/// - Toolsets list/toggle/config/models/provider/env/post-setup, Terminal backends, Computer Use status, Profile runtime/browser/delegation settings
/// - MCP servers list/toggle/add/remove/test/tool include-exclude filter & native loopback OAuth
///
/// NOTE: Deprecated `/api/mcp/catalog/install` (HTTP 410 in Hermes Gateway v1.0.0) is intentionally NOT exposed.
public protocol DashboardSkillsToolsMCPGatewayProtocol: Sendable {
    // Skills
    func listSkills(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [GatewaySkillItem]
    func toggleSkill(accountId: String, baseURL: String, profile: String, name: String, enabled: Bool, proxy: ProxyConfig) async throws
    func getSkillContent(accountId: String, baseURL: String, profile: String, name: String, proxy: ProxyConfig) async throws -> SkillContentView
    func saveSkillContent(accountId: String, baseURL: String, profile: String, name: String, content: String, proxy: ProxyConfig) async throws
    func createSkill(accountId: String, baseURL: String, profile: String, name: String, content: String, category: String?, proxy: ProxyConfig) async throws
    func lockSkill(accountId: String, baseURL: String, profile: String, name: String, locked: Bool, proxy: ProxyConfig) async throws

    // Skills Hub & Actions
    func listSkillHubSources(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> SkillHubSourcesView
    func listOfficialSkills(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [OfficialSkillInfo]
    func searchSkillHub(accountId: String, baseURL: String, profile: String, query: String, source: String?, limit: Int?, proxy: ProxyConfig) async throws -> SkillHubSearchView
    func previewSkillHub(accountId: String, baseURL: String, profile: String, identifier: String, proxy: ProxyConfig) async throws -> SkillHubPreview
    func scanSkillHub(accountId: String, baseURL: String, profile: String, identifier: String, proxy: ProxyConfig) async throws -> SkillHubScanResult
    func installSkillHub(accountId: String, baseURL: String, profile: String, identifier: String, proxy: ProxyConfig) async throws -> GatewayActionSpawnResult
    func uninstallSkillHub(accountId: String, baseURL: String, profile: String, name: String, proxy: ProxyConfig) async throws -> GatewayActionSpawnResult
    func updateSkillHub(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> GatewayActionSpawnResult
    func listSkillHubUpdates(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [SkillHubUpdateItem]
    func getGatewayActionStatus(accountId: String, baseURL: String, name: String, lines: Int, actionId: String?, proxy: ProxyConfig) async throws -> GatewayActionStatus

    // Toolsets, Terminal, Computer Use & Profile Settings
    func listToolsets(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [GatewayToolsetItem]
    func toggleToolset(accountId: String, baseURL: String, profile: String, name: String, enabled: Bool, proxy: ProxyConfig) async throws
    func getToolsetConfig(accountId: String, baseURL: String, profile: String, name: String, proxy: ProxyConfig) async throws -> ToolsetConfigView
    func getToolsetModels(accountId: String, baseURL: String, profile: String, name: String, provider: String?, proxy: ProxyConfig) async throws -> ToolsetModelsView
    func setToolsetModel(accountId: String, baseURL: String, profile: String, name: String, model: String, provider: String?, proxy: ProxyConfig) async throws -> ToolsetModelSaveResult
    func setToolsetProvider(accountId: String, baseURL: String, profile: String, name: String, provider: String, capability: String?, proxy: ProxyConfig) async throws -> ToolsetProviderSaveResult
    func setToolsetEnv(accountId: String, baseURL: String, profile: String, name: String, env: [String: String], proxy: ProxyConfig) async throws -> ToolsetEnvSaveResult
    func runToolsetPostSetup(accountId: String, baseURL: String, profile: String, name: String, key: String, proxy: ProxyConfig) async throws -> ToolsetPostSetupResult
    func listTerminalBackends(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> TerminalBackendsView
    func setTerminalBackend(accountId: String, baseURL: String, profile: String, backend: String, proxy: ProxyConfig) async throws -> String
    func getComputerUseStatus(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> ComputerUseStatus
    func readProfileSettings(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [String: ProfileSettingValue]
    func saveProfileSettings(accountId: String, baseURL: String, profile: String, before: [String: ProfileSettingValue], changes: [String: ProfileSettingValue], proxy: ProxyConfig) async throws -> [String: ProfileSettingValue]

    // MCP Servers & OAuth
    func listMCPServers(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [GatewayMCPServer]
    func toggleMCPServer(accountId: String, baseURL: String, profile: String, name: String, enabled: Bool, proxy: ProxyConfig) async throws
    func addMCPServer(accountId: String, baseURL: String, profile: String, draft: MCPServerDraft, proxy: ProxyConfig) async throws
    func removeMCPServer(accountId: String, baseURL: String, profile: String, name: String, proxy: ProxyConfig) async throws
    func testMCPServer(accountId: String, baseURL: String, profile: String, name: String, proxy: ProxyConfig) async throws -> MCPTestResult
    func updateMCPServerTools(accountId: String, baseURL: String, profile: String, name: String, include: [String]?, exclude: [String]?, proxy: ProxyConfig) async throws -> MCPToolsFilterResult

    func startMCPOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        coordinator: MCPOAuthLoopbackCoordinator,
        expectedLoginVersion: UInt64,
        loginVersionProvider: @escaping @Sendable (String) async -> UInt64,
        proxy: ProxyConfig
    ) async throws -> MCPOAuthStartResult

    func pollMCPOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        sessionId: String,
        coordinator: MCPOAuthLoopbackCoordinator,
        proxy: ProxyConfig
    ) async throws -> MCPOAuthPollResult

    func cancelMCPOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        sessionId: String,
        coordinator: MCPOAuthLoopbackCoordinator,
        proxy: ProxyConfig
    ) async throws
}

extension HermesDashboardClient: DashboardSkillsToolsMCPGatewayProtocol {
    private static func assertWriteOk(_ res: [String: Any], fallback: String, secrets: [String] = []) throws {
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            let raw = JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let cleaned = raw.isEmpty ? "" : Self.scrubSecrets(raw, extraSecrets: secrets)
            throw HermesError(message: cleaned.isEmpty ? fallback : cleaned)
        }
    }

    private static func mapSkillHubItem(_ raw: Any) -> SkillHubItem? {
        let m = JSONHelper.dict(raw)
        let name = JSONHelper.str(m["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let identifier = JSONHelper.str(m["identifier"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty || !identifier.isEmpty else { return nil }
        let trust = JSONHelper.str(m["trust_level"] ?? m["trustLevel"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let repoRaw = JSONHelper.str(m["repo"])
        let repo = HermesValidation.safeExternalHTTPURL(repoRaw)?.absoluteString
        let tags = JSONHelper.array(m["tags"]).compactMap { $0 as? String }
        return SkillHubItem(
            name: name.isEmpty ? identifier : name,
            description: JSONHelper.str(m["description"]),
            source: JSONHelper.str(m["source"]),
            identifier: identifier.isEmpty ? name : identifier,
            trustLevel: trust.isEmpty ? "community" : trust,
            repo: repo,
            tags: tags
        )
    }

    private static func mapInstalledMap(_ raw: Any?) -> [String: SkillHubInstalledEntry] {
        let dict = JSONHelper.dict(raw)
        var out: [String: SkillHubInstalledEntry] = [:]
        for (key, val) in dict where !key.isEmpty && key != "__proto__" && key != "constructor" && key != "prototype" {
            let entry = JSONHelper.dict(val)
            let name = entry["name"] as? String
            let trust = (entry["trust_level"] ?? entry["trustLevel"]) as? String
            let verdict = (entry["scan_verdict"] ?? entry["scanVerdict"]) as? String
            out[key] = SkillHubInstalledEntry(name: name, trustLevel: trust, scanVerdict: verdict)
        }
        return out
    }

    private static func mapActionSpawn(_ res: [String: Any], fallbackName: String = "") throws -> GatewayActionSpawnResult {
        try assertWriteOk(res, fallback: "网关未启动技能操作任务")
        let actionId = JSONHelper.str(res["action_id"] ?? res["actionId"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let name = JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let action = JSONHelper.str(res["action"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return GatewayActionSpawnResult(
            ok: true,
            name: !name.isEmpty ? name : (!action.isEmpty ? action : fallbackName),
            pid: JSONHelper.int(res["pid"]),
            actionId: actionId.isEmpty ? nil : actionId,
            alreadyRunning: JSONHelper.bool(res["already_running"] ?? res["alreadyRunning"]) ?? false
        )
    }

    private static func mapScanPolicy(_ rawPolicy: Any?, _ rawVerdict: Any?) -> SkillHubScanPolicy {
        if let s = rawPolicy as? String, let policy = SkillHubScanPolicy(rawValue: s) {
            return policy
        }
        let verdict = JSONHelper.str(rawVerdict).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return (verdict == "caution" || verdict == "warn") ? .ask : .block
    }

    // MARK: - Skills

    public func listSkills(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [GatewaySkillItem] {
        let pq = Self.profileQuery(profile)
        let raw = try await dashboardRequestAny(accountId: accountId, baseURL: baseURL, path: "/api/skills?\(pq)", proxy: proxy)
        let rows: [Any]
        if let arr = raw as? [Any] {
            rows = arr
        } else {
            rows = JSONHelper.array(JSONHelper.dict(raw)["skills"])
        }
        return rows.compactMap { item -> GatewaySkillItem? in
            let row = JSONHelper.dict(item)
            let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { return nil }
            return GatewaySkillItem(
                name: name,
                description: JSONHelper.str(row["description"]),
                category: JSONHelper.str(row["category"]),
                enabled: JSONHelper.bool(row["enabled"]) != false,
                locked: JSONHelper.bool(row["locked"]) == true
            )
        }
    }

    public func toggleSkill(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        enabled: Bool,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let cleanName = try SkillsToolsMCPValidation.assertValidSkillName(name)
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/toggle?\(pq)",
            method: "PUT",
            body: ["name": cleanName, "enabled": enabled, "profile": effectiveProfile],
            proxy: proxy
        )
        guard JSONHelper.bool(res["ok"]) == true else {
            throw HermesError(message: "网关没有确认此次变更")
        }
    }

    public func getSkillContent(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> SkillContentView {
        let cleanName = try SkillsToolsMCPValidation.assertValidSkillName(name)
        let query = Self.profileQuery(profile, extra: [URLQueryItem(name: "name", value: cleanName)])
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/content?\(query)",
            method: "GET",
            proxy: proxy
        )
        let returnedName = JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let path = JSONHelper.str(res["path"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return SkillContentView(
            name: returnedName.isEmpty ? cleanName : returnedName,
            content: JSONHelper.str(res["content"]),
            path: path.isEmpty ? nil : path
        )
    }

    public func saveSkillContent(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        content: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let cleanName = try SkillsToolsMCPValidation.assertValidSkillName(name)
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/content?\(pq)",
            method: "PUT",
            body: ["name": cleanName, "content": content, "profile": effectiveProfile],
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "保存 Skill 内容失败")
    }

    public func createSkill(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        content: String,
        category: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let cleanName = try SkillsToolsMCPValidation.assertValidSkillName(name)
        guard !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw HermesError(message: "请填写 Skill 名称和 SKILL.md 内容")
        }
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        var body: [String: Any] = ["name": cleanName, "content": content, "profile": effectiveProfile]
        if let cat = category?.trimmingCharacters(in: .whitespacesAndNewlines), !cat.isEmpty {
            body["category"] = cat
        }
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills?\(pq)",
            method: "POST",
            body: body,
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "创建 Skill 失败")
    }

    public func lockSkill(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        locked: Bool,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let cleanName = try SkillsToolsMCPValidation.assertValidSkillName(name)
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/lock?\(pq)",
            method: "PUT",
            body: ["name": cleanName, "locked": locked, "profile": effectiveProfile],
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "更新 Skill 锁定状态失败")
    }

    // MARK: - Skills Hub & Actions

    public func listSkillHubSources(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> SkillHubSourcesView {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/sources?\(pq)",
            method: "GET",
            proxy: proxy
        )
        let sources = JSONHelper.array(res["sources"]).compactMap { raw -> SkillHubSource? in
            let s = JSONHelper.dict(raw)
            let sid = JSONHelper.str(s["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !sid.isEmpty else { return nil }
            let label = JSONHelper.str(s["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return SkillHubSource(
                id: sid,
                label: label.isEmpty ? sid : label,
                available: JSONHelper.bool(s["available"]),
                rateLimited: JSONHelper.bool(s["rate_limited"] ?? s["rateLimited"]),
                searchable: JSONHelper.bool(s["searchable"])
            )
        }
        let featured = JSONHelper.array(res["featured"]).compactMap(Self.mapSkillHubItem)
        return SkillHubSourcesView(
            sources: sources,
            indexAvailable: JSONHelper.bool(res["index_available"] ?? res["indexAvailable"]) ?? false,
            featured: featured,
            installed: Self.mapInstalledMap(res["installed"])
        )
    }

    public func listOfficialSkills(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [OfficialSkillInfo] {
        let pq = Self.profileQuery(profile)
        let raw = try await dashboardRequestAny(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/official?\(pq)",
            method: "GET",
            proxy: proxy
        )
        let rows: [Any]
        if let arr = raw as? [Any] {
            rows = arr
        } else {
            let d = JSONHelper.dict(raw)
            rows = JSONHelper.array(d["skills"] ?? d["official"] ?? d["items"] ?? d["data"])
        }
        return rows.compactMap { entry -> OfficialSkillInfo? in
            let row = JSONHelper.dict(entry)
            guard let base = Self.mapSkillHubItem(row) else { return nil }
            return OfficialSkillInfo(
                item: base,
                category: JSONHelper.str(row["category"]),
                installed: JSONHelper.bool(row["installed"]) ?? false
            )
        }
    }

    public func searchSkillHub(
        accountId: String,
        baseURL: String,
        profile: String,
        query: String,
        source: String? = nil,
        limit: Int? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> SkillHubSearchView {
        var extra: [URLQueryItem] = [URLQueryItem(name: "q", value: query)]
        if let source, !source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            extra.append(URLQueryItem(name: "source", value: source))
        }
        if let limit, limit > 0 {
            extra.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        let q = Self.profileQuery(profile, extra: extra)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/search?\(q)",
            method: "GET",
            timeoutSeconds: 45,
            proxy: proxy
        )
        var counts: [String: Int] = [:]
        for (k, v) in JSONHelper.dict(res["source_counts"] ?? res["sourceCounts"]) {
            if let i = JSONHelper.int(v) { counts[k] = i }
        }
        let timedOut = JSONHelper.array(res["timed_out"] ?? res["timedOut"]).compactMap { $0 as? String }
        return SkillHubSearchView(
            results: JSONHelper.array(res["results"]).compactMap(Self.mapSkillHubItem),
            sourceCounts: counts,
            timedOut: timedOut,
            installed: Self.mapInstalledMap(res["installed"])
        )
    }

    public func previewSkillHub(
        accountId: String,
        baseURL: String,
        profile: String,
        identifier: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> SkillHubPreview {
        let q = Self.profileQuery(profile, extra: [URLQueryItem(name: "identifier", value: identifier)])
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/preview?\(q)",
            method: "GET",
            timeoutSeconds: 45,
            proxy: proxy
        )
        let item = Self.mapSkillHubItem(res) ?? SkillHubItem(
            name: JSONHelper.str(res["name"]).isEmpty ? identifier : JSONHelper.str(res["name"]),
            description: JSONHelper.str(res["description"]),
            source: JSONHelper.str(res["source"]),
            identifier: JSONHelper.str(res["identifier"]).isEmpty ? identifier : JSONHelper.str(res["identifier"]),
            trustLevel: JSONHelper.str(res["trust_level"] ?? res["trustLevel"]).isEmpty ? "community" : JSONHelper.str(res["trust_level"] ?? res["trustLevel"]),
            repo: HermesValidation.safeExternalHTTPURL(JSONHelper.str(res["repo"]))?.absoluteString,
            tags: JSONHelper.array(res["tags"]).compactMap { $0 as? String }
        )
        return SkillHubPreview(
            item: item,
            skillMd: JSONHelper.str(res["skill_md"] ?? res["skillMd"]),
            files: JSONHelper.array(res["files"]).compactMap { $0 as? String }
        )
    }

    public func scanSkillHub(
        accountId: String,
        baseURL: String,
        profile: String,
        identifier: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> SkillHubScanResult {
        let q = Self.profileQuery(profile, extra: [URLQueryItem(name: "identifier", value: identifier)])
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/scan?\(q)",
            method: "GET",
            timeoutSeconds: 45,
            proxy: proxy
        )
        var severityCounts: [String: Int] = [:]
        for (k, v) in JSONHelper.dict(res["severity_counts"] ?? res["severityCounts"]) {
            if let i = JSONHelper.int(v) { severityCounts[k] = i }
        }
        let tier1: SkillHubTier1Result?
        if let rawTier1 = res["tier1"] as? [String: Any] {
            let t1Findings = JSONHelper.array(rawTier1["findings"]).map { raw -> SkillHubTier1Finding in
                let f = JSONHelper.dict(raw)
                return SkillHubTier1Finding(
                    check: JSONHelper.str(f["check"]),
                    validator: JSONHelper.str(f["validator"]),
                    severity: JSONHelper.str(f["severity"]),
                    message: JSONHelper.str(f["message"]),
                    file: f["file"] as? String,
                    line: JSONHelper.int(f["line"]),
                    secretsClass: JSONHelper.bool(f["secrets_class"] ?? f["secretsClass"])
                )
            }
            tier1 = SkillHubTier1Result(
                passed: JSONHelper.bool(rawTier1["passed"]) ?? false,
                incompleteChecks: JSONHelper.bool(rawTier1["incomplete_checks"] ?? rawTier1["incompleteChecks"]),
                findings: t1Findings
            )
        } else {
            tier1 = nil
        }

        let findings = JSONHelper.array(res["findings"]).map { raw -> SkillHubScanFinding in
            let f = JSONHelper.dict(raw)
            return SkillHubScanFinding(
                severity: JSONHelper.str(f["severity"]),
                category: JSONHelper.str(f["category"]),
                file: JSONHelper.str(f["file"]),
                line: JSONHelper.int(f["line"]),
                description: JSONHelper.str(f["description"])
            )
        }
        let name = JSONHelper.str(res["name"])
        let returnedId = JSONHelper.str(res["identifier"])
        let trust = JSONHelper.str(res["trust_level"] ?? res["trustLevel"])
        let policyReason = (res["policy_reason"] ?? res["policyReason"]) as? String
        return SkillHubScanResult(
            name: name.isEmpty ? identifier : name,
            identifier: returnedId.isEmpty ? identifier : returnedId,
            source: JSONHelper.str(res["source"]),
            trustLevel: trust.isEmpty ? "community" : trust,
            verdict: JSONHelper.str(res["verdict"]),
            summary: JSONHelper.str(res["summary"]),
            policy: Self.mapScanPolicy(res["policy"], res["verdict"]),
            policyReason: policyReason,
            findings: findings,
            severityCounts: severityCounts,
            tier1: tier1
        )
    }

    public func installSkillHub(
        accountId: String,
        baseURL: String,
        profile: String,
        identifier: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GatewayActionSpawnResult {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/install?\(pq)",
            method: "POST",
            body: ["identifier": identifier, "profile": effectiveProfile],
            proxy: proxy
        )
        return try Self.mapActionSpawn(res)
    }

    public func uninstallSkillHub(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GatewayActionSpawnResult {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/uninstall?\(pq)",
            method: "POST",
            body: ["name": name, "profile": effectiveProfile],
            proxy: proxy
        )
        return try Self.mapActionSpawn(res, fallbackName: name)
    }

    public func updateSkillHub(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GatewayActionSpawnResult {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/update?\(pq)",
            method: "POST",
            body: ["profile": effectiveProfile],
            proxy: proxy
        )
        return try Self.mapActionSpawn(res)
    }

    public func listSkillHubUpdates(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [SkillHubUpdateItem] {
        let pq = Self.profileQuery(profile)
        let raw = try await dashboardRequestAny(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/skills/hub/updates?\(pq)",
            method: "GET",
            timeoutSeconds: 120,
            proxy: proxy
        )
        let rows: [Any]
        if let arr = raw as? [Any] {
            rows = arr
        } else {
            let d = JSONHelper.dict(raw)
            rows = JSONHelper.array(d["updates"] ?? d["items"] ?? d["skills"] ?? d["data"])
        }
        return rows.compactMap { entry -> SkillHubUpdateItem? in
            let u = JSONHelper.dict(entry)
            let name = JSONHelper.str(u["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let identifier = JSONHelper.str(u["identifier"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty || !identifier.isEmpty else { return nil }
            return SkillHubUpdateItem(
                name: name.isEmpty ? identifier : name,
                identifier: identifier.isEmpty ? name : identifier,
                source: JSONHelper.str(u["source"])
            )
        }
    }

    public func getGatewayActionStatus(
        accountId: String,
        baseURL: String,
        name: String,
        lines: Int = 50,
        actionId: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GatewayActionStatus {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "任务名称")
        let clampedLines = max(1, min(2000, lines))
        var comps = URLComponents()
        var items = [URLQueryItem(name: "lines", value: String(clampedLines))]
        if let aid = actionId?.trimmingCharacters(in: .whitespacesAndNewlines), !aid.isEmpty {
            items.append(URLQueryItem(name: "action_id", value: aid))
        }
        comps.queryItems = items
        let query = comps.percentEncodedQuery ?? "lines=\(clampedLines)"
        let encodedName = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/actions/\(encodedName)/status?\(query)",
            method: "GET",
            proxy: proxy
        )
        let returnedActionId = JSONHelper.str(res["action_id"] ?? res["actionId"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let archive = JSONHelper.str(res["archive"]).trimmingCharacters(in: .whitespacesAndNewlines)

        let activeWorkSummary: [String] = JSONHelper.array(res["active_work"] ?? res["activeWork"]).compactMap { entry in
            let d = JSONHelper.dict(entry)
            guard !d.isEmpty else { return nil }
            let kind = JSONHelper.str(d["kind"] ?? d["type"] ?? d["label"])
            let detail = JSONHelper.str(d["detail"] ?? d["title"] ?? d["id"])
            if !kind.isEmpty && !detail.isEmpty { return "\(kind): \(detail)" }
            return !detail.isEmpty ? detail : (!kind.isEmpty ? kind : nil)
        }

        let receipt: GatewayActionReceipt?
        if let r = res["receipt"] as? [String: Any] {
            let followups = JSONHelper.array(r["followups"]).compactMap { raw -> GatewayActionFollowup? in
                let f = JSONHelper.dict(raw)
                let step = JSONHelper.str(f["step"]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !step.isEmpty else { return nil }
                return GatewayActionFollowup(step: step, reason: JSONHelper.str(f["reason"]))
            }
            let fleetStates = JSONHelper.array(r["fleet_states"] ?? r["fleetStates"]).compactMap { $0 as? String }
            let userActionDict = JSONHelper.dict(r["user_action"] ?? r["userAction"])
            let userActionSummary = userActionDict.isEmpty
                ? nil
                : JSONHelper.str(userActionDict["message"] ?? userActionDict["action"] ?? userActionDict["title"])
            receipt = GatewayActionReceipt(
                outcome: r["outcome"] as? String,
                startedAt: (r["started_at"] ?? r["startedAt"]) as? String,
                finishedAt: (r["finished_at"] ?? r["finishedAt"]) as? String,
                actionId: (r["action_id"] ?? r["actionId"]) as? String,
                preSha: (r["pre_sha"] ?? r["preSha"]) as? String,
                postSha: (r["post_sha"] ?? r["postSha"]) as? String,
                postVersion: (r["post_version"] ?? r["postVersion"]) as? String,
                fleetStates: fleetStates,
                followups: followups,
                userActionSummary: userActionSummary?.isEmpty == true ? nil : userActionSummary
            )
        } else {
            receipt = nil
        }

        return GatewayActionStatus(
            name: JSONHelper.str(res["name"]).isEmpty ? safeName : JSONHelper.str(res["name"]),
            running: JSONHelper.bool(res["running"]) ?? false,
            exitCode: JSONHelper.int(res["exit_code"] ?? res["exitCode"]),
            pid: JSONHelper.int(res["pid"]),
            lines: JSONHelper.array(res["lines"]).compactMap { $0 as? String },
            actionId: returnedActionId.isEmpty ? nil : returnedActionId,
            archive: archive.isEmpty ? nil : archive,
            waitingForIdle: JSONHelper.bool(res["waiting_for_idle"] ?? res["waitingForIdle"]),
            canCancel: JSONHelper.bool(res["can_cancel"] ?? res["canCancel"]),
            cancelling: JSONHelper.bool(res["cancelling"]),
            cancelled: JSONHelper.bool(res["cancelled"]),
            waitRemainingSeconds: JSONHelper.double(res["wait_remaining_s"] ?? res["waitRemainingSeconds"]),
            activeWorkSummary: activeWorkSummary,
            receipt: receipt
        )
    }

    // MARK: - Toolsets, Terminal & Computer Use

    public func listToolsets(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [GatewayToolsetItem] {
        let pq = Self.profileQuery(profile)
        let raw = try await dashboardRequestAny(accountId: accountId, baseURL: baseURL, path: "/api/tools/toolsets?\(pq)", proxy: proxy)
        let rows: [Any]
        if let arr = raw as? [Any] {
            rows = arr
        } else {
            rows = JSONHelper.array(JSONHelper.dict(raw)["toolsets"])
        }
        return rows.compactMap { item -> GatewayToolsetItem? in
            let row = JSONHelper.dict(item)
            let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { return nil }
            return GatewayToolsetItem(
                name: name,
                label: JSONHelper.str(row["label"]),
                description: JSONHelper.str(row["description"]),
                enabled: JSONHelper.bool(row["enabled"]) == true,
                configured: JSONHelper.bool(row["configured"]) == true,
                tools: JSONHelper.array(row["tools"]).compactMap { $0 as? String }
            )
        }
    }

    public func toggleToolset(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        enabled: Bool,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "工具集名称")
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/toolsets/\(encoded)?\(pq)",
            method: "PUT",
            body: ["enabled": enabled, "profile": effectiveProfile],
            proxy: proxy
        )
        guard JSONHelper.bool(res["ok"]) == true else {
            throw HermesError(message: "网关没有确认此次变更")
        }
    }

    public func getToolsetConfig(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ToolsetConfigView {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "工具集名称")
        let pq = Self.profileQuery(profile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/toolsets/\(encoded)/config?\(pq)",
            method: "GET",
            proxy: proxy
        )
        let providers = JSONHelper.array(res["providers"]).compactMap { raw -> ToolsetProviderRow? in
            let row = JSONHelper.dict(raw)
            let pName = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !pName.isEmpty else { return nil }
            let envVars = JSONHelper.array(row["env_vars"] ?? row["envVars"]).compactMap { rawEnv -> ToolsetEnvVar? in
                let e = JSONHelper.dict(rawEnv)
                let key = JSONHelper.str(e["key"]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard SkillsToolsMCPValidation.isValidEnvKey(key) else { return nil }
                let prompt = JSONHelper.str(e["prompt"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let url = HermesValidation.safeExternalHTTPURL(JSONHelper.str(e["url"]))?.absoluteString
                return ToolsetEnvVar(
                    key: key,
                    prompt: prompt.isEmpty ? key : prompt,
                    url: url,
                    defaultValue: e["default"] as? String,
                    isSet: JSONHelper.bool(e["is_set"] ?? e["isSet"]) ?? false
                )
            }
            let postSetup = JSONHelper.str(row["post_setup"] ?? row["postSetup"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let managedFeature = JSONHelper.str(row["managed_nous_feature"] ?? row["managedNousFeature"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let badge = JSONHelper.str(row["badge"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let tag = JSONHelper.str(row["tag"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let status = JSONHelper.str(row["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let webBackend = JSONHelper.str(row["web_backend"] ?? row["webBackend"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let ttsProvider = JSONHelper.str(row["tts_provider"] ?? row["ttsProvider"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let caps: [String]? = (row["capabilities"] as? [Any])?.compactMap {
                ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            }.filter { !$0.isEmpty }

            return ToolsetProviderRow(
                name: pName,
                badge: badge.isEmpty ? nil : badge,
                tag: tag.isEmpty ? nil : tag,
                envVars: envVars,
                postSetup: postSetup.isEmpty ? nil : postSetup,
                requiresNousAuth: JSONHelper.bool(row["requires_nous_auth"] ?? row["requiresNousAuth"]) ?? false,
                managedNousFeature: managedFeature.isEmpty ? nil : managedFeature,
                isActive: JSONHelper.bool(row["is_active"] ?? row["isActive"]) ?? false,
                status: status.isEmpty ? nil : status,
                webBackend: webBackend.isEmpty ? nil : webBackend,
                capabilities: caps,
                ttsProvider: ttsProvider.isEmpty ? nil : ttsProvider
            )
        }
        let activeProvider = JSONHelper.str(res["active_provider"] ?? res["activeProvider"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let activeSearch = JSONHelper.str(res["active_search_backend"] ?? res["activeSearchBackend"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let activeExtract = JSONHelper.str(res["active_extract_backend"] ?? res["activeExtractBackend"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ToolsetConfigView(
            name: JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? safeName : JSONHelper.str(res["name"]),
            hasCategory: JSONHelper.bool(res["has_category"] ?? res["hasCategory"]) ?? false,
            providers: providers,
            activeProvider: activeProvider.isEmpty ? nil : activeProvider,
            activeSearchBackend: activeSearch.isEmpty ? nil : activeSearch,
            activeExtractBackend: activeExtract.isEmpty ? nil : activeExtract,
            searchViaNous: JSONHelper.bool(res["search_via_nous"] ?? res["searchViaNous"]),
            extractViaNous: JSONHelper.bool(res["extract_via_nous"] ?? res["extractViaNous"])
        )
    }

    public func getToolsetModels(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        provider: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ToolsetModelsView {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "工具集名称")
        var extra: [URLQueryItem] = []
        if let p = provider?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            extra.append(URLQueryItem(name: "provider", value: p))
        }
        let q = Self.profileQuery(profile, extra: extra)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/toolsets/\(encoded)/models?\(q)",
            method: "GET",
            proxy: proxy
        )
        let models = JSONHelper.array(res["models"]).compactMap { raw -> ToolsetModelOption? in
            let m = JSONHelper.dict(raw)
            let mid = JSONHelper.str(m["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !mid.isEmpty else { return nil }
            let display = JSONHelper.str(m["display"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let speed = JSONHelper.str(m["speed"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let strengths = JSONHelper.str(m["strengths"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let price = JSONHelper.str(m["price"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return ToolsetModelOption(
                id: mid,
                display: display.isEmpty ? mid : display,
                speed: speed.isEmpty ? nil : speed,
                strengths: strengths.isEmpty ? nil : strengths,
                price: price.isEmpty ? nil : price
            )
        }
        let current = JSONHelper.str(res["current"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let def = JSONHelper.str(res["default"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let returnedProvider = JSONHelper.str(res["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let plugin = JSONHelper.str(res["plugin"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ToolsetModelsView(
            name: JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? safeName : JSONHelper.str(res["name"]),
            hasModels: JSONHelper.bool(res["has_models"] ?? res["hasModels"]) ?? false,
            provider: returnedProvider.isEmpty ? nil : returnedProvider,
            plugin: plugin.isEmpty ? nil : plugin,
            models: models,
            current: current.isEmpty ? nil : current,
            defaultModel: def.isEmpty ? nil : def
        )
    }

    public func setToolsetModel(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        model: String,
        provider: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ToolsetModelSaveResult {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "工具集名称")
        let cleanModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanModel.isEmpty else {
            throw HermesError(message: "请选择有效的工具集模型")
        }
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        var body: [String: Any] = ["model": cleanModel, "profile": effectiveProfile]
        if let p = provider?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            body["provider"] = p
        }
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/toolsets/\(encoded)/model?\(pq)",
            method: "PUT",
            body: body,
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "网关未保存工具集模型")
        let plugin = JSONHelper.str(res["plugin"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ToolsetModelSaveResult(
            ok: true,
            name: JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? safeName : JSONHelper.str(res["name"]),
            model: JSONHelper.str(res["model"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? cleanModel : JSONHelper.str(res["model"]),
            plugin: plugin.isEmpty ? nil : plugin
        )
    }

    public func setToolsetProvider(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        provider: String,
        capability: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ToolsetProviderSaveResult {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "工具集名称")
        let cleanProvider = provider.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanProvider.isEmpty else {
            throw HermesError(message: "请选择有效的工具集供应商")
        }
        if let cap = capability, cap != "search", cap != "extract" {
            throw HermesError(message: "工具集能力仅支持 search 或 extract")
        }
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        var body: [String: Any] = ["provider": cleanProvider, "profile": effectiveProfile]
        if let capability { body["capability"] = capability }
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/toolsets/\(encoded)/provider?\(pq)",
            method: "PUT",
            body: body,
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "网关未保存工具集供应商")
        let feature = JSONHelper.str(res["feature"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ToolsetProviderSaveResult(
            ok: true,
            name: JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? safeName : JSONHelper.str(res["name"]),
            provider: JSONHelper.str(res["provider"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? cleanProvider : JSONHelper.str(res["provider"]),
            capability: (res["capability"] as? String) ?? capability,
            needsNousAuth: JSONHelper.bool(res["needs_nous_auth"] ?? res["needsNousAuth"]),
            feature: feature.isEmpty ? nil : feature
        )
    }

    public func setToolsetEnv(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        env: [String: String],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ToolsetEnvSaveResult {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "工具集名称")
        var cleanEnv: [String: String] = [:]
        var secrets: [String] = []
        for (rawKey, rawValue) in env {
            let k = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
            guard SkillsToolsMCPValidation.isValidEnvKey(k) else {
                throw HermesError(message: "环境变量名无效（仅支持大写字母、数字和下划线）")
            }
            let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
            cleanEnv[k] = trimmed
            if !trimmed.isEmpty { secrets.append(trimmed) }
        }
        guard !cleanEnv.isEmpty else {
            throw HermesError(message: "请至少填写一个环境变量")
        }
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/toolsets/\(encoded)/env?\(pq)",
            method: "PUT",
            body: ["env": cleanEnv, "profile": effectiveProfile],
            proxy: proxy,
            redactSecrets: secrets
        )
        try Self.assertWriteOk(res, fallback: "网关未保存工具集环境变量", secrets: secrets)
        var isSet: [String: Bool] = [:]
        for (k, v) in JSONHelper.dict(res["is_set"] ?? res["isSet"]) where SkillsToolsMCPValidation.isValidEnvKey(k) {
            isSet[k] = JSONHelper.bool(v) ?? false
        }
        return ToolsetEnvSaveResult(
            ok: true,
            name: JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? safeName : JSONHelper.str(res["name"]),
            saved: JSONHelper.array(res["saved"]).compactMap { $0 as? String },
            skipped: JSONHelper.array(res["skipped"]).compactMap { $0 as? String },
            isSet: isSet
        )
    }

    public func runToolsetPostSetup(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        key: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ToolsetPostSetupResult {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "工具集名称")
        let safeKey = try SkillsToolsMCPValidation.assertSafeSegment(key, label: "后置安装项")
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/toolsets/\(encoded)/post-setup?\(pq)",
            method: "POST",
            body: ["key": safeKey, "profile": effectiveProfile],
            timeoutSeconds: 30,
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "网关未启动工具集后置安装任务")
        let actionId = JSONHelper.str(res["action_id"] ?? res["actionId"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ToolsetPostSetupResult(
            ok: true,
            name: JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "tools-post-setup" : JSONHelper.str(res["name"]),
            pid: JSONHelper.int(res["pid"]),
            actionId: actionId.isEmpty ? nil : actionId,
            alreadyRunning: JSONHelper.bool(res["already_running"] ?? res["alreadyRunning"]) ?? false,
            key: JSONHelper.str(res["key"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? safeKey : JSONHelper.str(res["key"])
        )
    }

    public func listTerminalBackends(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> TerminalBackendsView {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/terminal/backends?\(pq)",
            method: "GET",
            proxy: proxy
        )
        let rows = JSONHelper.array(res["backends"]).compactMap { raw -> TerminalBackendRow? in
            let row = JSONHelper.dict(raw)
            let bName = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !bName.isEmpty else { return nil }
            let label = JSONHelper.str(row["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let status = JSONHelper.str(row["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return TerminalBackendRow(
                name: bName,
                label: label.isEmpty ? bName : label,
                description: JSONHelper.str(row["description"]).trimmingCharacters(in: .whitespacesAndNewlines),
                active: JSONHelper.bool(row["active"]) ?? false,
                status: status.isEmpty ? "unavailable" : status,
                detail: Self.scrubSecrets(JSONHelper.str(row["detail"]).trimmingCharacters(in: .whitespacesAndNewlines))
            )
        }
        let active = JSONHelper.str(res["active"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedActive = !active.isEmpty ? active : (rows.first(where: { $0.active })?.name ?? "local")
        return TerminalBackendsView(active: resolvedActive, backends: rows)
    }

    public func setTerminalBackend(
        accountId: String,
        baseURL: String,
        profile: String,
        backend: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> String {
        let clean = try SkillsToolsMCPValidation.assertSafeSegment(backend, label: "终端后端").lowercased()
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/terminal/backend?\(pq)",
            method: "PUT",
            body: ["backend": clean, "profile": effectiveProfile],
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "网关未保存终端后端")
        let returned = JSONHelper.str(res["backend"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return returned.isEmpty ? clean : returned
    }

    public func getComputerUseStatus(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ComputerUseStatus {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/tools/computer-use/status?\(pq)",
            method: "GET",
            timeoutSeconds: 25,
            proxy: proxy
        )
        let checks = JSONHelper.array(res["checks"]).compactMap { raw -> ComputerUseCheck? in
            let item = JSONHelper.dict(raw)
            let label = JSONHelper.str(item["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !label.isEmpty else { return nil }
            return ComputerUseCheck(
                label: label,
                status: JSONHelper.str(item["status"]).trimmingCharacters(in: .whitespacesAndNewlines),
                message: Self.scrubSecrets(JSONHelper.str(item["message"]).trimmingCharacters(in: .whitespacesAndNewlines))
            )
        }
        let version = JSONHelper.str(res["version"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let rawError = JSONHelper.str(res["error"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ComputerUseStatus(
            platform: JSONHelper.str(res["platform"]).trimmingCharacters(in: .whitespacesAndNewlines),
            platformSupported: JSONHelper.bool(res["platform_supported"] ?? res["platformSupported"]) ?? false,
            installed: JSONHelper.bool(res["installed"]) ?? false,
            version: version.isEmpty ? nil : version,
            ready: JSONHelper.bool(res["ready"]),
            canGrant: JSONHelper.bool(res["can_grant"] ?? res["canGrant"]) ?? false,
            checks: checks,
            error: rawError.isEmpty ? nil : Self.scrubSecrets(rawError),
            accessibility: JSONHelper.bool(res["accessibility"]),
            screenRecording: JSONHelper.bool(res["screen_recording"] ?? res["screenRecording"]),
            screenRecordingCapturable: JSONHelper.bool(res["screen_recording_capturable"] ?? res["screenRecordingCapturable"])
        )
    }

    public func readProfileSettings(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [String: ProfileSettingValue] {
        let pq = Self.profileQuery(profile)
        let config = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config?\(pq)",
            method: "GET",
            proxy: proxy
        )
        return ProfileSettingsCodec.extract(from: config)
    }

    public func saveProfileSettings(
        accountId: String,
        baseURL: String,
        profile: String,
        before: [String: ProfileSettingValue],
        changes: [String: ProfileSettingValue],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [String: ProfileSettingValue] {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let live = try await readProfileSettings(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, proxy: proxy)
        let patch = try ProfileSettingsCodec.makePatch(before: before, changes: changes, live: live)
        guard !patch.isEmpty else { return live }
        let saved = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config?\(pq)",
            method: "PUT",
            body: ["config": patch, "profile": effectiveProfile],
            proxy: proxy
        )
        guard JSONHelper.bool(saved["ok"]) == true else {
            throw HermesError(message: "网关未保存此次变更")
        }
        let confirmed = try await readProfileSettings(accountId: accountId, baseURL: baseURL, profile: effectiveProfile, proxy: proxy)
        let submitted = ProfileSettingsCodec.extract(from: patch)
        for key in changes.keys {
            if let expected = submitted[key], confirmed[key] != expected {
                throw HermesError(message: "保存后读回的设置有差异，请刷新查看网关当前值")
            }
        }
        return confirmed
    }

    // MARK: - MCP Servers & Native Loopback OAuth

    public func listMCPServers(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [GatewayMCPServer] {
        let pq = Self.profileQuery(profile)
        let raw = try await dashboardRequestAny(accountId: accountId, baseURL: baseURL, path: "/api/mcp/servers?\(pq)", proxy: proxy)
        let rows: [Any]
        if let arr = raw as? [Any] {
            rows = arr
        } else {
            rows = JSONHelper.array(JSONHelper.dict(raw)["servers"])
        }
        return rows.compactMap { item -> GatewayMCPServer? in
            let row = JSONHelper.dict(item)
            let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { return nil }
            let url = JSONHelper.str(row["url"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let command = JSONHelper.str(row["command"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let args = JSONHelper.array(row["args"]).compactMap { $0 as? String }
            let auth = JSONHelper.str(row["auth"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let envKeys = JSONHelper.array(row["env_keys"]).compactMap { $0 as? String }
            let pluginRaw = JSONHelper.str(row["plugin"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let plugin = !pluginRaw.isEmpty ? pluginRaw : (JSONHelper.str(row["source"]) == "plugin" ? "插件" : nil)

            var toolsFilter: MCPToolsFilter?
            if let rawTools = row["tools"] as? [String: Any] {
                let inc = (rawTools["include"] as? [Any])?.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                let exc = (rawTools["exclude"] as? [Any])?.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                if inc != nil || (exc?.isEmpty == false) {
                    toolsFilter = MCPToolsFilter(include: inc, exclude: (exc?.isEmpty == false) ? exc : nil)
                }
            }
            return GatewayMCPServer(
                name: name,
                enabled: JSONHelper.bool(row["enabled"]) == true,
                plugin: plugin,
                url: url.isEmpty ? nil : url,
                command: command.isEmpty ? nil : command,
                args: args,
                auth: auth.isEmpty ? nil : auth,
                envKeys: envKeys,
                tools: toolsFilter
            )
        }
    }

    public func toggleMCPServer(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        enabled: Bool,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "MCP 服务名称")
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/mcp/servers/\(encoded)/enabled?\(pq)",
            method: "PUT",
            body: ["enabled": enabled, "profile": effectiveProfile],
            proxy: proxy
        )
        guard JSONHelper.bool(res["ok"]) == true else {
            throw HermesError(message: "网关没有确认此次变更")
        }
    }

    public func addMCPServer(
        accountId: String,
        baseURL: String,
        profile: String,
        draft: MCPServerDraft,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let name = try SkillsToolsMCPValidation.assertSafeSegment(draft.name, label: "MCP 服务名称")
        let url = draft.url.trimmingCharacters(in: .whitespacesAndNewlines)
        let command = draft.command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard url.isEmpty != command.isEmpty else {
            throw HermesError(message: "请选择 HTTP 地址或 Stdio 命令")
        }
        if !url.isEmpty {
            _ = try SkillsToolsMCPValidation.assertValidMCPEndpoint(url)
        }
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        var body: [String: Any] = ["name": name, "profile": effectiveProfile]
        var secrets: [String] = []
        if !url.isEmpty { body["url"] = url }
        if !command.isEmpty { body["command"] = command }
        if !draft.args.isEmpty { body["args"] = draft.args }
        if !draft.env.isEmpty {
            body["env"] = draft.env
            secrets.append(contentsOf: draft.env.values.filter { !$0.isEmpty })
        }
        if let auth = draft.auth?.trimmingCharacters(in: .whitespacesAndNewlines), !auth.isEmpty {
            body["auth"] = auth
        }
        let token = draft.bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if !token.isEmpty {
            body["bearer_token"] = token
            secrets.append(token)
        }
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/mcp/servers?\(pq)",
            method: "POST",
            body: body,
            proxy: proxy,
            redactSecrets: secrets
        )
        try Self.assertWriteOk(res, fallback: "添加 MCP 服务失败", secrets: secrets)
    }

    public func removeMCPServer(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "MCP 服务名称")
        let pq = Self.profileQuery(profile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/mcp/servers/\(encoded)?\(pq)",
            method: "DELETE",
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "删除 MCP 服务失败")
    }

    public func testMCPServer(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MCPTestResult {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "MCP 服务名称")
        let pq = Self.profileQuery(profile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/mcp/servers/\(encoded)/test?\(pq)",
            method: "POST",
            body: [:],
            proxy: proxy
        )
        let ok = JSONHelper.bool(res["ok"]) != false
        let tools = JSONHelper.array(res["tools"]).compactMap { item -> String? in
            if let s = item as? String, !s.isEmpty { return s }
            let n = JSONHelper.str(JSONHelper.dict(item)["name"])
            return n.isEmpty ? nil : n
        }
        return MCPTestResult(
            ok: ok,
            message: ok ? nil : "网关连接测试未通过",
            tools: tools,
            latencyMs: JSONHelper.double(res["latency_ms"])
        )
    }

    public func updateMCPServerTools(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        include: [String]? = nil,
        exclude: [String]? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MCPToolsFilterResult {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "MCP 服务名称")
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        var body: [String: Any] = ["profile": effectiveProfile]
        if let include { body["include"] = include }
        if let exclude { body["exclude"] = exclude }
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/mcp/servers/\(encoded)/tools?\(pq)",
            method: "PUT",
            body: body,
            proxy: proxy
        )
        try Self.assertWriteOk(res, fallback: "更新 MCP 工具过滤失败")
        var filter: MCPToolsFilter?
        if let rawTools = res["tools"] as? [String: Any] {
            let inc = (rawTools["include"] as? [Any])?.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let exc = (rawTools["exclude"] as? [Any])?.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            if inc != nil || exc != nil {
                filter = MCPToolsFilter(include: inc, exclude: exc)
            }
        }
        let returnedName = JSONHelper.str(res["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return MCPToolsFilterResult(ok: true, name: returnedName.isEmpty ? safeName : returnedName, tools: filter)
    }

    public func startMCPOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        coordinator: MCPOAuthLoopbackCoordinator,
        expectedLoginVersion: UInt64,
        loginVersionProvider: @escaping @Sendable (String) async -> UInt64,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MCPOAuthStartResult {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "MCP 服务名称")
        let effectiveProfile = profile.isEmpty ? "default" : profile

        let (server, redirectURI) = try await coordinator.beginListener(
            accountId: accountId,
            serverName: safeName,
            expectedLoginVersion: expectedLoginVersion,
            loginVersionProvider: loginVersionProvider
        ) { [weak self] sessionId, query in
            guard let self else { return }
            let currentVersion = await loginVersionProvider(accountId)
            guard currentVersion == expectedLoginVersion else { return }
            var params: [String: Any] = [
                "profile": effectiveProfile,
                "name": safeName,
                "session_id": sessionId
            ]
            if !query.code.isEmpty { params["code"] = query.code }
            if !query.state.isEmpty { params["state"] = query.state }
            if !query.error.isEmpty { params["error"] = query.error }
            if !query.iss.isEmpty { params["iss"] = query.iss }
            _ = try? await self.callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "mcp.servers.oauth.callback",
                params: params,
                timeoutSeconds: 15
            )
        }

        let res: [String: Any]
        do {
            res = try await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "mcp.servers.oauth.start",
                params: [
                    "profile": effectiveProfile,
                    "name": safeName,
                    "client_redirect_uri": redirectURI
                ],
                timeoutSeconds: 30
            )
        } catch let err as HermesError {
            await coordinator.discardPending(server)
            if err.statusCode == -32601 || err.statusCode == 404 || err.statusCode == 501 || err.code == "method_not_found" {
                throw HermesError(message: "当前 Hermes 网关版本不支持桌面端 MCP OAuth 授权", statusCode: 501, code: "mcp-oauth-unsupported")
            }
            throw err
        } catch {
            await coordinator.discardPending(server)
            throw error
        }

        if await server.isClosed {
            throw HermesError(message: "MCP OAuth 授权已被新的请求取代或取消", statusCode: 409)
        }

        let liveVersion = await loginVersionProvider(accountId)
        guard liveVersion == expectedLoginVersion else {
            await coordinator.discardPending(server)
            throw HermesError(message: "Hermes 登录已更改，请刷新", statusCode: 409)
        }

        let sessionId = JSONHelper.str(res["session_id"] ?? res["sessionId"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let rawAuthUrl = JSONHelper.str(res["auth_url"] ?? res["authUrl"])
        let authUrl = HermesValidation.safeExternalHTTPURL(rawAuthUrl)?.absoluteString ?? ""
        let rawStatus = JSONHelper.str(res["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let status = MCPOAuthStatus(rawValue: rawStatus) ?? .pending

        if status == .pending && (sessionId.isEmpty || authUrl.isEmpty) {
            await coordinator.discardPending(server)
            throw HermesError(message: "网关返回的 MCP OAuth 授权会话或地址无效", statusCode: 502)
        }

        if status == .approved || status == .error {
            await coordinator.discardPending(server)
        } else {
            await coordinator.activateListener(server, sessionId: sessionId)
        }

        let flow = JSONHelper.str(res["flow"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return MCPOAuthStartResult(
            ok: JSONHelper.bool(res["ok"]) != false && status != .error,
            sessionId: sessionId,
            authUrl: authUrl,
            flow: flow.isEmpty ? "oauth" : flow,
            status: status
        )
    }

    public func pollMCPOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        sessionId: String,
        coordinator: MCPOAuthLoopbackCoordinator,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MCPOAuthPollResult {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "MCP 服务名称")
        let safeSession = try SkillsToolsMCPValidation.assertSafeSegment(sessionId, label: "OAuth 会话 ID")
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let res: [String: Any]
        do {
            res = try await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "mcp.servers.oauth.poll",
                params: [
                    "profile": effectiveProfile,
                    "name": safeName,
                    "session_id": safeSession
                ],
                timeoutSeconds: 30
            )
        } catch {
            await coordinator.closeListener(accountId: accountId, sessionId: safeSession)
            throw error
        }

        let rawStatus = JSONHelper.str(res["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let status = MCPOAuthStatus(rawValue: rawStatus) ?? .pending
        if status == .approved || status == .error {
            await coordinator.closeListener(accountId: accountId, sessionId: safeSession)
        }

        let errMsgRaw = (res["error_message"] ?? res["errorMessage"]) as? String
        let errMsg = errMsgRaw.map { Self.scrubSecrets($0) }
        let authUrlRaw = (res["auth_url"] ?? res["authUrl"]) as? String
        let authUrl = authUrlRaw.flatMap { HermesValidation.safeExternalHTTPURL($0)?.absoluteString }
        let tools: [MCPOAuthToolSummary]? = (res["tools"] as? [Any])?.compactMap { raw -> MCPOAuthToolSummary? in
            let d = JSONHelper.dict(raw)
            let tName = JSONHelper.str(d["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !tName.isEmpty else { return nil }
            let desc = JSONHelper.str(d["description"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return MCPOAuthToolSummary(name: tName, description: desc.isEmpty ? nil : desc)
        }

        let returnedSession = JSONHelper.str(res["session_id"] ?? res["sessionId"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return MCPOAuthPollResult(
            ok: JSONHelper.bool(res["ok"]) != false,
            sessionId: returnedSession.isEmpty ? safeSession : returnedSession,
            status: status,
            errorMessage: errMsg,
            authUrl: authUrl,
            tools: tools
        )
    }

    public func cancelMCPOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        name: String,
        sessionId: String,
        coordinator: MCPOAuthLoopbackCoordinator,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "MCP 服务名称")
        let safeSession = try SkillsToolsMCPValidation.assertSafeSegment(sessionId, label: "OAuth 会话 ID")
        let effectiveProfile = profile.isEmpty ? "default" : profile
        await coordinator.closeListener(accountId: accountId, sessionId: safeSession)
        _ = try? await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "mcp.servers.oauth.cancel",
            params: [
                "profile": effectiveProfile,
                "name": safeName,
                "session_id": safeSession
            ],
            timeoutSeconds: 15
        )
    }
}
