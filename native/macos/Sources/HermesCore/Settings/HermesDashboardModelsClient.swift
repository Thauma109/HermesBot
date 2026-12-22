import Foundation

/// Gateway RPC surface for Phase 6A: Models, Reasoning Effort, Auxiliary Models,
/// Fallback Chain, Model Aliases, Provider Env/Credentials, Pools, Custom Endpoints, OAuth & Quota.
public protocol DashboardModelsGatewayProtocol: Sendable {
    func getModelCatalog(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> ModelCatalog
    func getAccountQuotaOverview(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> AccountQuotaOverview
    func setProfileModel(
        accountId: String,
        baseURL: String,
        profile: String,
        slot: String,
        task: String?,
        provider: String,
        model: String,
        reasoningEffort: String?,
        clearReasoningEffort: Bool,
        confirmed: Bool,
        proxy: ProxyConfig
    ) async throws -> ModelSaveResult
    func setSessionModel(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        model: String,
        provider: String?,
        proxy: ProxyConfig
    ) async throws
    func setSessionReasoningEffort(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        effort: ReasoningEffort,
        proxy: ProxyConfig
    ) async throws
    func setProfileReasoningEffort(
        accountId: String,
        baseURL: String,
        profile: String,
        effort: ReasoningEffort,
        proxy: ProxyConfig
    ) async throws

    func listAuxiliaryModels(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [AuxiliaryModelEntry]
    func getFallbackProviders(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [FallbackProviderEntry]
    func saveFallbackProviders(accountId: String, baseURL: String, profile: String, entries: [FallbackProviderEntry], proxy: ProxyConfig) async throws -> [FallbackProviderEntry]

    func listModelAliases(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [ModelAliasItem]
    func saveModelAlias(accountId: String, baseURL: String, profile: String, draft: ModelAliasDraft, isUpdate: Bool, proxy: ProxyConfig) async throws -> [ModelAliasItem]
    func deleteModelAlias(accountId: String, baseURL: String, profile: String, alias: String, source: ModelAliasSource?, proxy: ProxyConfig) async throws -> [ModelAliasItem]

    func listProviderEnv(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [ProviderEnvKeyItem]
    func setProviderEnv(accountId: String, baseURL: String, profile: String, key: String, value: String, proxy: ProxyConfig) async throws
    func deleteProviderEnv(accountId: String, baseURL: String, profile: String, key: String, proxy: ProxyConfig) async throws
    func validateProviderCredential(accountId: String, baseURL: String, profile: String, key: String, value: String, apiKey: String?, proxy: ProxyConfig) async throws -> ProviderValidateResult

    func listCredentialPools(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [CredentialPool]
    func addPoolCredential(accountId: String, baseURL: String, profile: String, provider: String, apiKey: String, label: String?, proxy: ProxyConfig) async throws
    func deletePoolCredential(accountId: String, baseURL: String, profile: String, provider: String, index: Int, proxy: ProxyConfig) async throws

    func listCustomEndpoints(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [CustomEndpointItem]
    func saveCustomEndpoint(accountId: String, baseURL: String, profile: String, draft: CustomEndpointDraft, proxy: ProxyConfig) async throws
    func activateCustomEndpoint(accountId: String, baseURL: String, profile: String, endpointId: String, proxy: ProxyConfig) async throws
    func deleteCustomEndpoint(accountId: String, baseURL: String, profile: String, endpointId: String, proxy: ProxyConfig) async throws
    func validateCustomEndpoint(accountId: String, baseURL: String, profile: String, draft: CustomEndpointDraft, proxy: ProxyConfig) async throws -> CustomEndpointValidateResult

    func listProviderOAuth(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [ProviderOAuthItem]
    func startProviderOAuth(accountId: String, baseURL: String, profile: String, providerId: String, proxy: ProxyConfig) async throws -> ProviderOAuthStartResult
    func pollProviderOAuth(accountId: String, baseURL: String, profile: String, providerId: String, sessionId: String, waitSeconds: Int, proxy: ProxyConfig) async throws -> ProviderOAuthPollResult
    func submitProviderOAuth(accountId: String, baseURL: String, profile: String, providerId: String, sessionId: String, code: String, proxy: ProxyConfig) async throws -> ProviderOAuthSubmitResult
    func cancelProviderOAuth(accountId: String, baseURL: String, profile: String, sessionId: String, proxy: ProxyConfig) async throws
    func disconnectProviderOAuth(accountId: String, baseURL: String, profile: String, providerId: String, proxy: ProxyConfig) async throws
}

extension HermesDashboardClient: DashboardModelsGatewayProtocol {
    // MARK: - Model Catalog & Quota Overview

    private func fetchModelOptionsRaw(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig
    ) async throws -> [String: Any] {
        let query = Self.profileQuery(profile, extra: [URLQueryItem(name: "explicit_only", value: "1")])
        do {
            return try await dashboardRequest(
                accountId: accountId,
                baseURL: baseURL,
                path: "/api/model/options?\(query)",
                method: "GET",
                proxy: proxy
            )
        } catch let err as HermesError where [404, 405, 501].contains(err.statusCode) {
            return try await callSocketWithAuthRetry(
                accountId: accountId,
                baseURL: baseURL,
                proxy: proxy,
                method: "model.options",
                params: ["profile": profile.isEmpty ? "default" : profile, "explicit_only": true]
            )
        }
    }

    public func getModelCatalog(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ModelCatalog {
        let raw = try await fetchModelOptionsRaw(accountId: accountId, baseURL: baseURL, profile: profile, proxy: proxy)
        guard let rawProviders = raw["providers"] as? [Any] else {
            throw HermesError(message: "Hermes 返回的模型目录格式无效", statusCode: 502)
        }
        var options: [ModelOption] = []
        for item in rawProviders {
            let provider = JSONHelper.dict(item)
            let slug = JSONHelper.str(provider["slug"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard ModelsValidation.isModelToken(slug), JSONHelper.bool(provider["authenticated"]) != false else {
                continue
            }
            let unavailable = Set(JSONHelper.array(provider["unavailable_models"]).compactMap { $0 as? String })
            let providerName = JSONHelper.str(provider["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let rootName = providerName.isEmpty ? slug : providerName
            for rawModel in JSONHelper.array(provider["models"]) {
                guard let model = rawModel as? String,
                      ModelsValidation.isModelToken(model),
                      model.lowercased() != "reset",
                      !unavailable.contains(model) else { continue }
                options.append(ModelOption(model: model, provider: slug, providerName: rootName))
            }
        }
        let profileModel = JSONHelper.str(raw["model"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let profileProvider = JSONHelper.str(raw["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ModelCatalog(
            profileModel: profileModel.isEmpty ? nil : profileModel,
            profileProvider: profileProvider.isEmpty ? nil : profileProvider,
            options: options
        )
    }

    public func getAccountQuotaOverview(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> AccountQuotaOverview {
        do {
            let raw = try await fetchModelOptionsRaw(accountId: accountId, baseURL: baseURL, profile: profile, proxy: proxy)
            let rawProviders = JSONHelper.array(raw["providers"]).map(JSONHelper.dict)
            var providers: [ProviderQuota] = []
            var seen = Set<String>()
            for row in rawProviders {
                let slug = JSONHelper.str(row["slug"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let authType = JSONHelper.str(row["auth_type"]).lowercased()
                guard ModelsValidation.isModelToken(slug),
                      JSONHelper.bool(row["authenticated"]) != false,
                      authType != "virtual",
                      slug.lowercased() != "auto",
                      !seen.contains(slug.lowercased()) else { continue }
                seen.insert(slug.lowercased())
                let isUserDefined = JSONHelper.bool(row["is_user_defined"]) == true
                let usage = isUserDefined ? nil : row["usage"]
                let rawName = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let providerName = rawName.isEmpty ? nil : String(rawName.prefix(120))
                let quota = HermesQuotaParser.parseCatalogQuota(provider: slug, providerName: providerName, usage: usage)
                providers.append(quota)
            }
            let profileProvider = JSONHelper.str(raw["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanProfileProvider = (ModelsValidation.isModelToken(profileProvider) && profileProvider.lowercased() != "auto")
                ? profileProvider : nil
            return AccountQuotaOverview(profileProvider: cleanProfileProvider, providers: providers, providersFailed: false)
        } catch {
            return AccountQuotaOverview(profileProvider: nil, providers: [], providersFailed: true)
        }
    }

    // MARK: - Profile & Session Model Selection

    public func setProfileModel(
        accountId: String,
        baseURL: String,
        profile: String,
        slot: String,
        task: String? = nil,
        provider: String,
        model: String,
        reasoningEffort: String? = nil,
        clearReasoningEffort: Bool = false,
        confirmed: Bool = false,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ModelSaveResult {
        guard slot == "main" || slot == "auxiliary" else {
            throw HermesError(message: "模型槽位无效")
        }
        guard ModelsValidation.isModelToken(provider),
              (ModelsValidation.isModelToken(model) || (slot == "auxiliary" && provider == "auto" && model.isEmpty)) else {
            throw HermesError(message: "模型或提供商无效")
        }
        var body: [String: Any] = [
            "scope": slot,
            "provider": provider,
            "model": model,
            "profile": profile.isEmpty ? "default" : profile
        ]
        if slot == "auxiliary" {
            guard let task, !task.isEmpty, task != "__reset__",
                  task.range(of: #"^[a-zA-Z0-9_.-]{1,128}$"#, options: .regularExpression) != nil else {
                throw HermesError(message: "辅助模型任务名无效")
            }
            body["task"] = task
        }
        if clearReasoningEffort {
            body["reasoning_effort"] = NSNull()
        } else if let reasoningEffort, !reasoningEffort.isEmpty {
            let normalized = reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard ReasoningEffort(rawValue: normalized) != nil else {
                throw HermesError(message: "推理强度值无效")
            }
            body["reasoning_effort"] = normalized
        }
        if confirmed {
            body["confirm_expensive_model"] = true
        }
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/model/set?\(query)",
            method: "POST",
            body: body,
            proxy: proxy
        )
        if JSONHelper.bool(res["confirm_required"]) == true {
            let warning = JSONHelper.str(res["confirm_message"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return ModelSaveResult(
                applied: false,
                warning: warning.isEmpty ? "网关要求确认模型变更。" : String(warning.prefix(2000))
            )
        }
        guard JSONHelper.bool(res["ok"]) == true else {
            let detail = JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"])
            throw HermesError(message: detail.isEmpty ? "网关未保存模型设置" : detail)
        }
        return ModelSaveResult(
            applied: true,
            provider: (res["provider"] as? String) ?? provider,
            model: (res["model"] as? String) ?? model
        )
    }

    public func setSessionModel(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        model: String,
        provider: String?,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let args = try ModelsValidation.modelCommandArguments(model: model, provider: provider)
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "session.command",
            params: [
                "profile": profile.isEmpty ? "default" : profile,
                "session_id": sessionId,
                "command": "/model \(args)"
            ]
        )
    }

    public func setSessionReasoningEffort(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        effort: ReasoningEffort,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let arg = effort == .none ? "off" : effort.rawValue
        _ = try await callSocketWithAuthRetry(
            accountId: accountId,
            baseURL: baseURL,
            proxy: proxy,
            method: "session.command",
            params: [
                "profile": profile.isEmpty ? "default" : profile,
                "session_id": sessionId,
                "command": "/reasoning \(arg)"
            ]
        )
    }

    public func setProfileReasoningEffort(
        accountId: String,
        baseURL: String,
        profile: String,
        effort: ReasoningEffort,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config?\(query)",
            method: "PUT",
            body: [
                "profile": profile.isEmpty ? "default" : profile,
                "config": ["agent": ["reasoning_effort": effort.rawValue]]
            ],
            proxy: proxy
        )
        if JSONHelper.bool(res["ok"]) == false {
            throw HermesError(message: "网关未保存默认推理强度")
        }
    }

    // MARK: - Auxiliary Models & Fallback Chain

    public func listAuxiliaryModels(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [AuxiliaryModelEntry] {
        let query = Self.profileQuery(profile)
        let data = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/model/auxiliary?\(query)",
            method: "GET",
            proxy: proxy
        )
        guard let rawTasks = data["tasks"] as? [Any] else {
            throw HermesError(message: "Hermes 返回的辅助模型格式无效", statusCode: 502)
        }
        return rawTasks.compactMap { raw -> AuxiliaryModelEntry? in
            let row = JSONHelper.dict(raw)
            let task = JSONHelper.str(row["task"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !task.isEmpty else { return nil }
            let label = JSONHelper.str(row["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let effort = JSONHelper.str(row["reasoning_effort"] ?? row["reasoningEffort"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let baseUrl = JSONHelper.str(row["base_url"] ?? row["baseUrl"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let hint = JSONHelper.str(row["hint"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let plugin = JSONHelper.str(row["plugin"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let inherit = JSONHelper.str(row["inherit_from"] ?? row["inheritFrom"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return AuxiliaryModelEntry(
                task: task,
                label: label.isEmpty ? nil : label,
                provider: JSONHelper.str(row["provider"]),
                model: JSONHelper.str(row["model"]),
                reasoningEffort: effort.isEmpty ? nil : effort,
                baseUrl: baseUrl.isEmpty ? nil : baseUrl,
                localEndpoint: JSONHelper.bool(row["local_endpoint"] ?? row["localEndpoint"]),
                hint: hint.isEmpty ? nil : hint,
                plugin: plugin.isEmpty ? nil : plugin,
                inheritFrom: inherit.isEmpty ? nil : inherit
            )
        }
    }

    public func getFallbackProviders(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [FallbackProviderEntry] {
        let query = Self.profileQuery(profile)
        let cfg = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config?\(query)",
            method: "GET",
            proxy: proxy
        )
        return Self.extractFallbackProviders(cfg)
    }

    public func saveFallbackProviders(
        accountId: String,
        baseURL: String,
        profile: String,
        entries: [FallbackProviderEntry],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [FallbackProviderEntry] {
        var payloadEntries: [[String: String]] = []
        for entry in entries {
            let p = entry.provider.trimmingCharacters(in: .whitespacesAndNewlines)
            let m = entry.model.trimmingCharacters(in: .whitespacesAndNewlines)
            guard ModelsValidation.isModelToken(p), ModelsValidation.isModelToken(m) else {
                throw HermesError(message: "回退链条目需要有效的供应商与模型 ID")
            }
            payloadEntries.append(["provider": p, "model": m])
        }
        let query = Self.profileQuery(profile)
        let saved = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config?\(query)",
            method: "PUT",
            body: [
                "profile": profile.isEmpty ? "default" : profile,
                "config": ["fallback_providers": payloadEntries]
            ],
            proxy: proxy
        )
        if JSONHelper.bool(saved["ok"]) == false || JSONHelper.bool(saved["success"]) == false {
            let detail = JSONHelper.str(saved["detail"] ?? saved["message"] ?? saved["error"])
            throw HermesError(message: detail.isEmpty ? "网关未保存回退模型链" : detail)
        }
        let verified = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config?\(query)",
            method: "GET",
            proxy: proxy
        )
        return Self.extractFallbackProviders(verified)
    }

    private static func extractFallbackProviders(_ cfg: [String: Any]) -> [FallbackProviderEntry] {
        var out: [FallbackProviderEntry] = []
        for item in JSONHelper.array(cfg["fallback_providers"]) {
            if let str = item as? String {
                let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
                if let slash = trimmed.firstIndex(of: "/"), slash > trimmed.startIndex, trimmed.index(after: slash) < trimmed.endIndex {
                    let p = String(trimmed[..<slash]).trimmingCharacters(in: .whitespaces)
                    let m = String(trimmed[trimmed.index(after: slash)...]).trimmingCharacters(in: .whitespaces)
                    if !p.isEmpty && !m.isEmpty {
                        out.append(FallbackProviderEntry(provider: p, model: m))
                    }
                }
                continue
            }
            let row = JSONHelper.dict(item)
            let p = JSONHelper.str(row["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let m = JSONHelper.str(row["model"]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !p.isEmpty && !m.isEmpty {
                out.append(FallbackProviderEntry(provider: p, model: m))
            }
        }
        return out
    }

    // MARK: - Model Aliases (Comment-Preserving Raw YAML)

    public func listModelAliases(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [ModelAliasItem] {
        let query = Self.profileQuery(profile)
        let cfg = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config?\(query)",
            method: "GET",
            proxy: proxy
        )
        return Self.extractModelAliases(cfg)
    }

    public func saveModelAlias(
        accountId: String,
        baseURL: String,
        profile: String,
        draft: ModelAliasDraft,
        isUpdate: Bool,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [ModelAliasItem] {
        let query = Self.profileQuery(profile)
        let secrets = [draft.apiKey].compactMap { $0 }
        if isUpdate {
            let raw = try await dashboardRequest(
                accountId: accountId,
                baseURL: baseURL,
                path: "/api/config/raw?\(query)",
                method: "GET",
                proxy: proxy
            )
            let yamlText = JSONHelper.str(raw["yaml"])
            let nextYaml = try ModelAliasYAMLHelper.upsertAlias(in: yamlText, draft: draft)
            let saved = try await dashboardRequest(
                accountId: accountId,
                baseURL: baseURL,
                path: "/api/config/raw?\(query)",
                method: "PUT",
                body: ["yaml_text": nextYaml, "profile": profile.isEmpty ? "default" : profile],
                proxy: proxy,
                redactSecrets: secrets
            )
            if JSONHelper.bool(saved["ok"]) == false {
                let msg = Self.scrubSecrets(JSONHelper.str(saved["detail"] ?? saved["message"] ?? saved["error"]), extraSecrets: secrets)
                throw HermesError(message: msg.isEmpty ? "网关未保存模型别名" : msg)
            }
        } else {
            // Validate using same rules
            _ = try ModelAliasYAMLHelper.upsertAlias(in: "", draft: draft)
            let aliasName = draft.alias.trimmingCharacters(in: .whitespacesAndNewlines)
            var entry: [String: Any] = ["model": draft.model.trimmingCharacters(in: .whitespacesAndNewlines)]
            if let p = draft.provider?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty { entry["provider"] = p }
            if let b = draft.baseUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !b.isEmpty { entry["base_url"] = b }
            if let k = draft.apiKey?.trimmingCharacters(in: .whitespacesAndNewlines), !k.isEmpty { entry["api_key"] = k }
            if let e = draft.keyEnv?.trimmingCharacters(in: .whitespacesAndNewlines), !e.isEmpty { entry["key_env"] = e }
            _ = try await dashboardRequest(
                accountId: accountId,
                baseURL: baseURL,
                path: "/api/config?\(query)",
                method: "PUT",
                body: [
                    "profile": profile.isEmpty ? "default" : profile,
                    "config": ["model_aliases": [aliasName: entry]]
                ],
                proxy: proxy,
                redactSecrets: secrets
            )
        }
        return try await listModelAliases(accountId: accountId, baseURL: baseURL, profile: profile, proxy: proxy)
    }

    public func deleteModelAlias(
        accountId: String,
        baseURL: String,
        profile: String,
        alias: String,
        source: ModelAliasSource?,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [ModelAliasItem] {
        let trimmed = alias.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 64, ModelsValidation.isSafeRecordKey(trimmed) else {
            throw HermesError(message: "模型别名无效")
        }
        let query = Self.profileQuery(profile)
        let raw = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config/raw?\(query)",
            method: "GET",
            proxy: proxy
        )
        let yamlText = JSONHelper.str(raw["yaml"])
        let result = try ModelAliasYAMLHelper.deleteAlias(from: yamlText, aliasName: trimmed, source: source)
        guard result.removed else {
            throw HermesError(message: "未在网关配置文件中找到该模型别名，请刷新后重试", statusCode: 404)
        }
        let saved = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/config/raw?\(query)",
            method: "PUT",
            body: ["yaml_text": result.yaml, "profile": profile.isEmpty ? "default" : profile],
            proxy: proxy
        )
        if JSONHelper.bool(saved["ok"]) == false {
            throw HermesError(message: "网关未删除模型别名")
        }
        return try await listModelAliases(accountId: accountId, baseURL: baseURL, profile: profile, proxy: proxy)
    }

    internal static func extractModelAliases(_ cfg: [String: Any]) -> [ModelAliasItem] {
        var items: [ModelAliasItem] = []
        let direct = JSONHelper.dict(cfg["model_aliases"])
        for (rawKey, rawVal) in direct {
            let name = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
            guard ModelsValidation.isSafeRecordKey(name) else { continue }
            let row = JSONHelper.dict(rawVal)
            let model = JSONHelper.str(row["model"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !model.isEmpty else { continue }
            let provider = JSONHelper.str(row["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let baseUrl = JSONHelper.str(row["base_url"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let keyEnv = JSONHelper.str(row["key_env"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let hasApiKey = !JSONHelper.str(row["api_key"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            items.append(ModelAliasItem(
                alias: name,
                source: .modelAliases,
                model: model,
                provider: provider.isEmpty ? nil : provider,
                baseUrl: baseUrl.isEmpty ? nil : baseUrl,
                hasApiKey: hasApiKey,
                keyEnv: keyEnv.isEmpty ? nil : keyEnv
            ))
        }
        let modelSection = JSONHelper.dict(cfg["model"])
        let currentProvider = JSONHelper.str(modelSection["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let simple = JSONHelper.dict(modelSection["aliases"])
        for (rawKey, rawVal) in simple {
            let name = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
            guard ModelsValidation.isSafeRecordKey(name) else { continue }
            if let strVal = rawVal as? String {
                let val = strVal.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !val.isEmpty else { continue }
                let provider: String
                let model: String
                if let slash = val.firstIndex(of: "/"), slash > val.startIndex {
                    provider = String(val[..<slash]).trimmingCharacters(in: .whitespaces)
                    model = String(val[val.index(after: slash)...]).trimmingCharacters(in: .whitespaces)
                } else {
                    provider = currentProvider
                    model = val
                }
                guard !model.isEmpty else { continue }
                items.append(ModelAliasItem(
                    alias: name,
                    source: .modelDotAliases,
                    model: model,
                    provider: provider.isEmpty ? nil : provider,
                    hasApiKey: false
                ))
            } else {
                let row = JSONHelper.dict(rawVal)
                let model = JSONHelper.str(row["model"]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !model.isEmpty else { continue }
                let provider = JSONHelper.str(row["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let baseUrl = JSONHelper.str(row["base_url"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let keyEnv = JSONHelper.str(row["key_env"]).trimmingCharacters(in: .whitespacesAndNewlines)
                let hasApiKey = !JSONHelper.str(row["api_key"]).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                let resolvedProvider = provider.isEmpty ? currentProvider : provider
                items.append(ModelAliasItem(
                    alias: name,
                    source: .modelDotAliases,
                    model: model,
                    provider: resolvedProvider.isEmpty ? nil : resolvedProvider,
                    baseUrl: baseUrl.isEmpty ? nil : baseUrl,
                    hasApiKey: hasApiKey,
                    keyEnv: keyEnv.isEmpty ? nil : keyEnv
                ))
            }
        }
        return items.sorted { $0.alias.localizedCaseInsensitiveCompare($1.alias) == .orderedAscending }
    }

    // MARK: - Provider Env & Credential Validation

    public func listProviderEnv(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [ProviderEnvKeyItem] {
        let query = Self.profileQuery(profile)
        let data = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/env?\(query)",
            method: "GET",
            proxy: proxy
        )
        let rawVars = JSONHelper.array(data["vars"] ?? data["env"] ?? data["items"] ?? data["keys"])
        if !rawVars.isEmpty {
            return rawVars.compactMap { raw -> ProviderEnvKeyItem? in
                let item = JSONHelper.dict(raw)
                let key = JSONHelper.str(item["key"] ?? item["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !key.isEmpty else { return nil }
                let configured = JSONHelper.bool(item["configured"] ?? item["is_set"] ?? item["set"] ?? item["has_value"]) == true
                return Self.mapEnvItem(key: key, item: item, configured: configured)
            }
        }
        let values = JSONHelper.dict(data["values"] ?? data)
        var out: [ProviderEnvKeyItem] = []
        for (key, val) in values where ModelsValidation.isValidEnvKey(key) {
            if let flag = val as? Bool {
                out.append(ProviderEnvKeyItem(key: key, configured: flag))
            } else {
                let item = JSONHelper.dict(val)
                let configured = JSONHelper.bool(item["configured"] ?? item["is_set"] ?? item["set"] ?? item["has_value"]) == true
                out.append(Self.mapEnvItem(key: key, item: item, configured: configured))
            }
        }
        return out.sorted { $0.key < $1.key }
    }

    private static func mapEnvItem(key: String, item: [String: Any], configured: Bool) -> ProviderEnvKeyItem {
        let label = JSONHelper.str(item["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let provider = JSONHelper.str(item["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let providerLabel = JSONHelper.str(item["provider_label"] ?? item["providerLabel"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let description = JSONHelper.str(item["description"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let category = JSONHelper.str(item["category"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let redactedValue = JSONHelper.str(item["redacted_value"] ?? item["redactedValue"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return ProviderEnvKeyItem(
            key: key,
            label: label.isEmpty ? nil : label,
            provider: provider.isEmpty ? nil : provider,
            providerLabel: providerLabel.isEmpty ? nil : providerLabel,
            description: description.isEmpty ? nil : description,
            category: category.isEmpty ? nil : category,
            redactedValue: redactedValue.isEmpty ? nil : redactedValue,
            channelManaged: JSONHelper.bool(item["channel_managed"] ?? item["channelManaged"]),
            custom: JSONHelper.bool(item["custom"]),
            configured: configured
        )
    }

    public func setProviderEnv(
        accountId: String,
        baseURL: String,
        profile: String,
        key: String,
        value: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanVal = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard ModelsValidation.isValidEnvKey(cleanKey) else {
            throw HermesError(message: "环境变量名无效（仅支持大写字母、数字和下划线）")
        }
        guard !cleanVal.isEmpty else {
            throw HermesError(message: "请输入有效的凭据或配置值")
        }
        let query = Self.profileQuery(profile)
        _ = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/env?\(query)",
            method: "PUT",
            body: [
                "key": cleanKey,
                "value": cleanVal,
                "profile": profile.isEmpty ? "default" : profile,
                "provider_setup": true
            ],
            proxy: proxy,
            redactSecrets: [cleanVal]
        )
    }

    public func deleteProviderEnv(
        accountId: String,
        baseURL: String,
        profile: String,
        key: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard ModelsValidation.isValidEnvKey(cleanKey) else {
            throw HermesError(message: "环境变量名无效")
        }
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/env?\(query)",
            method: "DELETE",
            body: ["key": cleanKey, "profile": profile.isEmpty ? "default" : profile],
            proxy: proxy
        )
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            throw HermesError(message: "删除环境变量失败")
        }
    }

    public func validateProviderCredential(
        accountId: String,
        baseURL: String,
        profile: String,
        key: String,
        value: String,
        apiKey: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ProviderValidateResult {
        let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanVal = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanApiKey = apiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard ModelsValidation.isValidEnvKey(cleanKey) else {
            throw HermesError(message: "环境变量名无效")
        }
        guard !cleanVal.isEmpty else {
            throw HermesError(message: "请输入有效的凭据或地址")
        }
        let secrets = [cleanVal, cleanApiKey].filter { !$0.isEmpty }
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/validate?\(query)",
            method: "POST",
            body: [
                "key": cleanKey,
                "value": cleanVal,
                "api_key": cleanApiKey,
                "profile": profile.isEmpty ? "default" : profile
            ],
            proxy: proxy,
            redactSecrets: secrets
        )
        let models = JSONHelper.array(res["models"]).compactMap { $0 as? String }
        let resolved = HermesValidation.safeExternalHTTPURL(JSONHelper.str(res["resolved_base_url"] ?? res["resolvedBaseUrl"]))?.absoluteString
        return ProviderValidateResult(
            ok: JSONHelper.bool(res["ok"]) == true,
            reachable: JSONHelper.bool(res["reachable"]) == true,
            message: Self.scrubSecrets(JSONHelper.str(res["message"]), extraSecrets: secrets),
            models: models,
            resolvedBaseUrl: resolved
        )
    }

    // MARK: - Credential Pools

    public func listCredentialPools(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [CredentialPool] {
        let query = Self.profileQuery(profile)
        let data = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/credentials/pool?\(query)",
            method: "GET",
            proxy: proxy
        )
        guard let rawProviders = data["providers"] as? [Any] else {
            throw HermesError(message: "网关未返回有效的凭据池列表", statusCode: 502)
        }
        return rawProviders.compactMap { raw -> CredentialPool? in
            let pool = JSONHelper.dict(raw)
            let provider = JSONHelper.str(pool["provider"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !provider.isEmpty else { return nil }
            let entries = JSONHelper.array(pool["entries"]).enumerated().compactMap { (idx, rawEntry) -> CredentialPoolEntry? in
                let row = JSONHelper.dict(rawEntry)
                let id = JSONHelper.str(row["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !id.isEmpty else { return nil }
                let explicitIdx = JSONHelper.int(row["index"])
                let resolvedIdx = (explicitIdx != nil && explicitIdx! >= 1) ? explicitIdx! : (idx + 1)
                return CredentialPoolEntry(
                    index: resolvedIdx,
                    id: id,
                    label: JSONHelper.str(row["label"]),
                    authType: JSONHelper.str(row["auth_type"]),
                    requestCount: JSONHelper.int(row["request_count"])
                )
            }
            guard !entries.isEmpty else { return nil }
            return CredentialPool(provider: provider, entries: entries)
        }
    }

    public func addPoolCredential(
        accountId: String,
        baseURL: String,
        profile: String,
        provider: String,
        apiKey: String,
        label: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let p = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard p.range(of: #"^[a-z0-9][a-z0-9_.:-]{0,127}$"#, options: .regularExpression) != nil else {
            throw HermesError(message: "供应商 ID 无效")
        }
        guard !key.isEmpty, key.count <= 8192, !key.contains("\n"), !key.contains("\r") else {
            throw HermesError(message: "请输入有效的 API Key")
        }
        var body: [String: Any] = ["provider": p, "api_key": key]
        if !cleanLabel.isEmpty { body["label"] = String(cleanLabel.prefix(120)) }
        let query = Self.profileQuery(profile)
        let saved = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/credentials/pool?\(query)",
            method: "POST",
            body: body,
            proxy: proxy,
            redactSecrets: [key]
        )
        guard JSONHelper.bool(saved["ok"]) == true else {
            throw HermesError(message: "网关未确认新增凭据，请刷新凭据池")
        }
    }

    public func deletePoolCredential(
        accountId: String,
        baseURL: String,
        profile: String,
        provider: String,
        index: Int,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let p = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard p.range(of: #"^[a-z0-9][a-z0-9_.:-]{0,127}$"#, options: .regularExpression) != nil, index >= 1 else {
            throw HermesError(message: "凭据池参数无效")
        }
        let encoded = p.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? p
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/credentials/pool/\(encoded)/\(index)?\(query)",
            method: "DELETE",
            proxy: proxy
        )
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            throw HermesError(message: "删除凭据池条目失败")
        }
    }

    // MARK: - Custom Endpoints

    public func listCustomEndpoints(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [CustomEndpointItem] {
        let query = Self.profileQuery(profile)
        let data = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/custom-endpoints?\(query)",
            method: "GET",
            proxy: proxy
        )
        let rows = JSONHelper.array(data["endpoints"] ?? data["items"]).map(JSONHelper.dict)
        return rows.compactMap { row -> CustomEndpointItem? in
            let id = JSONHelper.str(row["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedName = name.isEmpty ? id : name
            let resolvedId = id.isEmpty ? name : id
            guard !resolvedName.isEmpty else { return nil }
            let models = (row["models"] as? [Any])?.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let apiMode = JSONHelper.str(row["api_mode"] ?? row["apiMode"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let preview = JSONHelper.str(row["api_key_preview"] ?? row["apiKeyPreview"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let source = JSONHelper.str(row["source"]).trimmingCharacters(in: .whitespacesAndNewlines)
            return CustomEndpointItem(
                id: resolvedId,
                name: resolvedName,
                baseUrl: JSONHelper.str(row["base_url"] ?? row["baseUrl"]),
                model: JSONHelper.str(row["model"]),
                models: models,
                apiMode: apiMode.isEmpty ? nil : apiMode,
                contextLength: JSONHelper.int(row["context_length"] ?? row["contextLength"]),
                discoverModels: JSONHelper.bool(row["discover_models"] ?? row["discoverModels"]),
                active: JSONHelper.bool(row["is_current"]) == true || JSONHelper.bool(row["active"]) == true || JSONHelper.bool(row["is_default"]) == true,
                hasApiKey: JSONHelper.bool(row["has_api_key"] ?? row["api_key_set"] ?? row["configured"]) == true,
                apiKeyPreview: preview.isEmpty ? nil : preview,
                source: source.isEmpty ? nil : source
            )
        }
    }

    public func saveCustomEndpoint(
        accountId: String,
        baseURL: String,
        profile: String,
        draft: CustomEndpointDraft,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let endpointURL = draft.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = draft.model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !endpointURL.isEmpty, !model.isEmpty else {
            throw HermesError(message: "请填写端点名称、Base URL 和模型 ID")
        }
        guard HermesValidation.safeExternalHTTPURL(endpointURL) != nil else {
            throw HermesError(message: "自定义端点 Base URL 必须是有效的 http/https 地址")
        }
        let cleanApiKey = draft.clearApiKey ? "" : (draft.apiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        var body: [String: Any] = [
            "name": name,
            "base_url": endpointURL,
            "model": model,
            "make_default": draft.makeDefault
        ]
        if let id = draft.id, !id.isEmpty { body["id"] = id }
        if draft.clearApiKey {
            body["api_key"] = ""
        } else if !cleanApiKey.isEmpty {
            body["api_key"] = cleanApiKey
        }
        if let apiMode = draft.apiMode, !apiMode.isEmpty { body["api_mode"] = apiMode }
        if let contextLength = draft.contextLength, contextLength > 0 { body["context_length"] = contextLength }
        if let discover = draft.discoverModels { body["discover_models"] = discover }
        if let models = draft.models { body["models"] = models.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty } }

        let query = Self.profileQuery(profile)
        _ = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/custom-endpoints?\(query)",
            method: "POST",
            body: body,
            proxy: proxy,
            redactSecrets: cleanApiKey.isEmpty ? [] : [cleanApiKey]
        )
    }

    public func activateCustomEndpoint(
        accountId: String,
        baseURL: String,
        profile: String,
        endpointId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        guard ModelsValidation.isValidCustomEndpointId(endpointId) else {
            throw HermesError(message: "自定义端点 ID 无效")
        }
        let encoded = endpointId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? endpointId
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/custom-endpoints/\(encoded)/activate?\(query)",
            method: "POST",
            body: [:],
            proxy: proxy
        )
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            throw HermesError(message: "激活自定义端点失败")
        }
    }

    public func deleteCustomEndpoint(
        accountId: String,
        baseURL: String,
        profile: String,
        endpointId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        guard ModelsValidation.isValidCustomEndpointId(endpointId) else {
            throw HermesError(message: "自定义端点 ID 无效")
        }
        let encoded = endpointId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? endpointId
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/custom-endpoints/\(encoded)?\(query)",
            method: "DELETE",
            proxy: proxy
        )
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            throw HermesError(message: "删除自定义端点失败")
        }
    }

    public func validateCustomEndpoint(
        accountId: String,
        baseURL: String,
        profile: String,
        draft: CustomEndpointDraft,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> CustomEndpointValidateResult {
        let endpointURL = draft.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !endpointURL.isEmpty, HermesValidation.safeExternalHTTPURL(endpointURL) != nil else {
            throw HermesError(message: "请先填写有效的端点 Base URL")
        }
        let cleanApiKey = draft.apiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var body: [String: Any] = [
            "name": draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "custom" : draft.name.trimmingCharacters(in: .whitespacesAndNewlines),
            "base_url": endpointURL,
            "model": draft.model.trimmingCharacters(in: .whitespacesAndNewlines)
        ]
        if !cleanApiKey.isEmpty { body["api_key"] = cleanApiKey }
        if let apiMode = draft.apiMode, !apiMode.isEmpty { body["api_mode"] = apiMode }

        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/custom-endpoints/validate?\(query)",
            method: "POST",
            body: body,
            proxy: proxy,
            redactSecrets: cleanApiKey.isEmpty ? [] : [cleanApiKey]
        )
        let models = JSONHelper.array(res["models"]).compactMap { $0 as? String }
        let transportChecked = JSONHelper.str(res["transport_checked"] ?? res["transportChecked"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let resolved = HermesValidation.safeExternalHTTPURL(JSONHelper.str(res["resolved_base_url"] ?? res["resolvedBaseUrl"]))?.absoluteString
        return CustomEndpointValidateResult(
            ok: JSONHelper.bool(res["ok"]) == true,
            reachable: JSONHelper.bool(res["reachable"]) == true,
            message: Self.scrubSecrets(JSONHelper.str(res["message"]), extraSecrets: cleanApiKey.isEmpty ? [] : [cleanApiKey]),
            models: models,
            transportChecked: transportChecked.isEmpty ? nil : transportChecked,
            resolvedBaseUrl: resolved
        )
    }

    // MARK: - Provider OAuth

    public func listProviderOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> [ProviderOAuthItem] {
        let query = Self.profileQuery(profile)
        let raw = try await dashboardRequestAny(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/oauth?\(query)",
            method: "GET",
            proxy: proxy
        )
        let rows: [Any]
        if let arr = raw as? [Any] {
            rows = arr
        } else {
            let dict = JSONHelper.dict(raw)
            rows = JSONHelper.array(dict["providers"] ?? dict["items"] ?? dict["data"])
        }
        return rows.compactMap { entry -> ProviderOAuthItem? in
            let item = JSONHelper.dict(entry)
            let pid = JSONHelper.str(item["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !pid.isEmpty else { return nil }
            let st = JSONHelper.dict(item["status"])
            let status = ProviderOAuthStatus(
                loggedIn: JSONHelper.bool(st["logged_in"] ?? st["loggedIn"]) == true,
                sourceLabel: {
                    let s = JSONHelper.str(st["source_label"] ?? st["sourceLabel"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    return s.isEmpty ? nil : s
                }(),
                tokenPreview: st["token_preview"] as? String ?? st["tokenPreview"] as? String,
                expiresAt: st["expires_at"] as? String ?? st["expiresAt"] as? String,
                accountTier: st["account_tier"] as? String ?? st["accountTier"] as? String,
                error: {
                    let e = JSONHelper.str(st["error"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    return e.isEmpty ? nil : e
                }()
            )
            let name = JSONHelper.str(item["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let subtitle = JSONHelper.str(item["subtitle"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let flow = JSONHelper.str(item["flow"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let docs = HermesValidation.safeExternalHTTPURL(JSONHelper.str(item["docs_url"] ?? item["docsUrl"]))?.absoluteString ?? ""
            return ProviderOAuthItem(
                id: pid,
                name: name.isEmpty ? pid : name,
                flow: flow.isEmpty ? "external" : flow,
                subtitle: subtitle.isEmpty ? nil : subtitle,
                cliCommand: JSONHelper.str(item["cli_command"] ?? item["cliCommand"]),
                docsUrl: docs,
                disconnectable: JSONHelper.bool(item["disconnectable"]) == true,
                status: status
            )
        }
    }

    public func startProviderOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        providerId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ProviderOAuthStartResult {
        guard ModelsValidation.isValidCustomEndpointId(providerId) else {
            throw HermesError(message: "供应商 ID 无效")
        }
        let encoded = providerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? providerId
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/oauth/\(encoded)/start?\(query)",
            method: "POST",
            body: ["profile": profile.isEmpty ? "default" : profile],
            proxy: proxy
        )
        let sessionId = JSONHelper.str(res["session_id"] ?? res["sessionId"])
        guard !sessionId.isEmpty else {
            throw HermesError(message: "网关未返回 OAuth 会话 ID", statusCode: 502)
        }
        let userCode = JSONHelper.str(res["user_code"] ?? res["userCode"])
        let verificationUrl = HermesValidation.safeExternalHTTPURL(JSONHelper.str(res["verification_url"] ?? res["verificationUrl"]))?.absoluteString
        let authUrl = HermesValidation.safeExternalHTTPURL(JSONHelper.str(res["auth_url"] ?? res["authUrl"]))?.absoluteString
        return ProviderOAuthStartResult(
            sessionId: sessionId,
            flow: JSONHelper.str(res["flow"]) == "pkce" ? "pkce" : "device_code",
            userCode: userCode.isEmpty ? nil : userCode,
            verificationUrl: verificationUrl,
            authUrl: authUrl,
            expiresIn: JSONHelper.int(res["expires_in"] ?? res["expiresIn"]) ?? 300,
            pollInterval: max(2, JSONHelper.int(res["poll_interval"] ?? res["pollInterval"]) ?? 5)
        )
    }

    public func pollProviderOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        providerId: String,
        sessionId: String,
        waitSeconds: Int = 0,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ProviderOAuthPollResult {
        let ep = providerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? providerId
        let es = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        var extra: [URLQueryItem] = []
        if waitSeconds > 0 { extra.append(URLQueryItem(name: "wait", value: String(waitSeconds))) }
        let query = Self.profileQuery(profile, extra: extra)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/oauth/\(ep)/poll/\(es)?\(query)",
            method: "GET",
            timeoutSeconds: waitSeconds > 0 ? 35 : 15,
            proxy: proxy
        )
        return ProviderOAuthPollResult(
            sessionId: JSONHelper.str(res["session_id"] ?? res["sessionId"]).isEmpty ? sessionId : JSONHelper.str(res["session_id"] ?? res["sessionId"]),
            status: JSONHelper.str(res["status"]).isEmpty ? "pending" : JSONHelper.str(res["status"]),
            errorMessage: res["error_message"] as? String ?? res["errorMessage"] as? String,
            accountEmail: res["account_email"] as? String ?? res["accountEmail"] as? String,
            model: res["model"] as? String
        )
    }

    public func submitProviderOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        providerId: String,
        sessionId: String,
        code: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ProviderOAuthSubmitResult {
        let cleanCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanCode.isEmpty else {
            throw HermesError(message: "请输入有效的授权码或回调链接")
        }
        let ep = providerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? providerId
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/oauth/\(ep)/submit?\(query)",
            method: "POST",
            body: ["session_id": sessionId, "code": cleanCode],
            proxy: proxy,
            redactSecrets: [cleanCode]
        )
        let ok = JSONHelper.bool(res["ok"]) != false && JSONHelper.bool(res["success"]) != false
        let status = JSONHelper.str(res["status"]).isEmpty ? (ok ? "approved" : "error") : JSONHelper.str(res["status"])
        let msg = Self.scrubSecrets(JSONHelper.str(res["message"] ?? res["detail"]), extraSecrets: [cleanCode])
        return ProviderOAuthSubmitResult(
            ok: ok,
            status: status,
            message: msg.isEmpty ? nil : msg,
            accountEmail: res["account_email"] as? String ?? res["accountEmail"] as? String
        )
    }

    public func cancelProviderOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        sessionId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let es = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        let query = Self.profileQuery(profile)
        _ = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/oauth/sessions/\(es)?\(query)",
            method: "DELETE",
            proxy: proxy
        )
    }

    public func disconnectProviderOAuth(
        accountId: String,
        baseURL: String,
        profile: String,
        providerId: String,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws {
        let ep = providerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? providerId
        let query = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/providers/oauth/\(ep)?\(query)",
            method: "DELETE",
            proxy: proxy
        )
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            throw HermesError(message: "断开供应商 OAuth 授权失败")
        }
    }
}
