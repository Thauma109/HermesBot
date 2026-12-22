import Foundation

/// Gateway RPC surface for Phase 6D:
/// - Cron jobs CRUD (with v1.0.0 fields), pause/resume/run/cancel, job runs history, delivery targets & automation blueprints
/// - Messaging channels list/config/test (with `deny_all` security warning), WhatsApp/Telegram QR onboarding & pairings
/// - Webhooks CRUD & MoA presets editor
/// - Operations: system stats, config issues, Curator, Doctor, Security Audit, Backup create/download, Gateway restart, Online Update lifecycle & Logs viewer
public protocol DashboardCronChannelsOpsGatewayProtocol: Sendable {
    // Cron & Blueprints
    func listCronJobs(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [CronJobItem]
    func listCronTargets(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [CronDeliveryTarget]
    func listCronRuns(accountId: String, baseURL: String, profile: String, jobId: String, limit: Int, proxy: ProxyConfig) async throws -> [CronJobRun]
    func createCronJob(accountId: String, baseURL: String, profile: String, draft: CronJobDraft, proxy: ProxyConfig) async throws -> CronJobItem
    func updateCronJob(accountId: String, baseURL: String, profile: String, jobId: String, draft: CronJobDraft, proxy: ProxyConfig) async throws -> CronJobItem
    func toggleCronJob(accountId: String, baseURL: String, profile: String, jobId: String, pause: Bool, proxy: ProxyConfig) async throws
    func runCronJob(accountId: String, baseURL: String, profile: String, jobId: String, proxy: ProxyConfig) async throws
    func cancelCronJob(accountId: String, baseURL: String, profile: String, jobId: String, proxy: ProxyConfig) async throws -> CronCancelResult
    func deleteCronJob(accountId: String, baseURL: String, profile: String, jobId: String, proxy: ProxyConfig) async throws
    func listCronBlueprints(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [CronBlueprint]
    func instantiateCronBlueprint(accountId: String, baseURL: String, profile: String, blueprint: String, values: [String: String], proxy: ProxyConfig) async throws -> CronJobItem

    // Messaging Channels, QR Onboarding & Pairings
    func listMessagingChannels(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [GatewayChannelItem]
    func saveMessagingChannelConfig(accountId: String, baseURL: String, profile: String, channel: String, enabled: Bool?, env: [String: String], clearEnv: [String], proxy: ProxyConfig) async throws -> MessagingChannelSaveResult
    func testMessagingChannel(accountId: String, baseURL: String, profile: String, channel: String, proxy: ProxyConfig) async throws -> MessagingChannelTestResult
    func startChannelQROnboarding(accountId: String, baseURL: String, profile: String, platform: ChannelQRPlatform, mode: String, allowedUsers: String, resetSession: Bool, botName: String?, proxy: ProxyConfig) async throws -> ChannelQRStatusResult
    func getChannelQROnboardingStatus(accountId: String, baseURL: String, platform: ChannelQRPlatform, pairingId: String, proxy: ProxyConfig) async throws -> ChannelQRStatusResult
    func applyChannelQROnboarding(accountId: String, baseURL: String, profile: String, platform: ChannelQRPlatform, pairingId: String, allowedUserIds: [String], mode: String?, allowedUsers: String?, proxy: ProxyConfig) async throws -> ChannelQRApplyResult
    func cancelChannelQROnboarding(accountId: String, baseURL: String, platform: ChannelQRPlatform, pairingId: String, proxy: ProxyConfig) async throws
    func listPairings(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [PairingItem]
    func approvePairing(accountId: String, baseURL: String, profile: String, platform: String, requestId: String?, code: String?, proxy: ProxyConfig) async throws
    func revokePairing(accountId: String, baseURL: String, profile: String, platform: String, userId: String, proxy: ProxyConfig) async throws

    // Webhooks & MoA
    func listWebhooks(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> WebhooksView
    func enableWebhooks(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> WebhookEnableResult
    func createWebhook(accountId: String, baseURL: String, profile: String, draft: WebhookDraft, proxy: ProxyConfig) async throws -> WebhookSubscription
    func toggleWebhookEnabled(accountId: String, baseURL: String, profile: String, name: String, enabled: Bool, proxy: ProxyConfig) async throws -> Bool
    func deleteWebhook(accountId: String, baseURL: String, profile: String, name: String, proxy: ProxyConfig) async throws
    func getMoAConfig(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> MoAConfig
    func saveMoAConfig(accountId: String, baseURL: String, profile: String, config: MoAConfig, proxy: ProxyConfig) async throws -> MoAConfig

    // Operations, Logs & Online Update
    func getSystemStats(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> SystemStats
    func getConfigIssues(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> [ConfigIssue]
    func getCuratorStatus(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> CuratorStatus
    func setCuratorPaused(accountId: String, baseURL: String, profile: String, paused: Bool, proxy: ProxyConfig) async throws -> Bool
    func runCuratorNow(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> GatewayActionSpawnResult
    func runDoctor(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> OpsActionRunResult
    func runSecurityAudit(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> OpsActionRunResult
    func runBackup(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> OpsActionRunResult
    func downloadBackup(accountId: String, baseURL: String, profile: String, archive: String, proxy: ProxyConfig) async throws -> WorkspaceBinaryDownload
    func restartGateway(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig) async throws -> OpsActionRunResult
    func checkHermesUpdate(accountId: String, baseURL: String, profile: String, force: Bool, proxy: ProxyConfig) async throws -> BackendUpdateCheck
    func startHermesUpdate(accountId: String, baseURL: String, force: Bool, escalate: Bool, actionId: String?, proxy: ProxyConfig) async throws -> UpdateStartResult
    func cancelHermesUpdate(accountId: String, baseURL: String, actionId: String?, proxy: ProxyConfig) async throws -> UpdateCancelResult
    func getHermesUpdateActiveWork(accountId: String, baseURL: String, proxy: ProxyConfig) async throws -> UpdateActiveWorkView
    func getHermesUpdateReceipt(accountId: String, baseURL: String, proxy: ProxyConfig) async throws -> UpdateReceiptView?
    func readGatewayLogs(accountId: String, baseURL: String, profile: String, file: String, lines: Int, level: String?, component: String?, search: String?, proxy: ProxyConfig) async throws -> GatewayLogsView
}

extension HermesDashboardClient: DashboardCronChannelsOpsGatewayProtocol {
    private static let editableChannels: Set<String> = [
        "telegram", "discord", "slack", "whatsapp", "signal", "matrix", "feishu", "dingtalk", "wecom"
    ]

    private static func mapCronJob(_ row: [String: Any]) -> CronJobItem? {
        let id = JSONHelper.str(row["id"]).isEmpty ? JSONHelper.str(row["job_id"]) : JSONHelper.str(row["id"])
        guard !id.isEmpty else { return nil }
        let scheduleConfig = JSONHelper.dict(row["schedule"])
        let scheduleStr = (row["schedule"] as? String)
            ?? (row["schedule_display"] as? String)
            ?? (scheduleConfig["display"] as? String)
            ?? ""
        let scheduleInput: String
        if let s = row["schedule"] as? String, !s.isEmpty {
            scheduleInput = s
        } else if let expr = scheduleConfig["expr"] as? String, !expr.isEmpty {
            scheduleInput = expr
        } else if let runAt = scheduleConfig["run_at"] as? String, !runAt.isEmpty {
            scheduleInput = runAt
        } else if JSONHelper.str(scheduleConfig["kind"]) == "interval", let mins = JSONHelper.int(scheduleConfig["minutes"]) {
            scheduleInput = "every \(mins)m"
        } else {
            scheduleInput = scheduleStr
        }
        let repeatRaw = (row["repeat"] as? [String: Any])?["times"] ?? row["repeat"]
        let repeatValue = Self.scalarString(repeatRaw)
        let exec = CronStateHelper.executionState(from: row)
        let paused = JSONHelper.bool(row["paused"]) == true || exec.state == "paused" || (exec.state == nil && JSONHelper.bool(row["enabled"]) == false)
        let liveId = JSONHelper.str(JSONHelper.dict(row["live_execution"])["id"])
        let latestId = JSONHelper.str(JSONHelper.dict(row["latest_execution"])["id"])
        let runningExecId = !liveId.isEmpty ? liveId : (!latestId.isEmpty ? latestId : nil)
        let lastStatus = Self.trimmedOrNil(row["last_status"] ?? row["lastStatus"])

        let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        return CronJobItem(
            id: id,
            name: name.isEmpty ? id : name,
            schedule: scheduleStr,
            scheduleInput: scheduleInput,
            prompt: row["prompt"] as? String,
            enabled: JSONHelper.bool(row["enabled"]) != false && !paused,
            paused: paused,
            state: exec.state,
            deliver: row["deliver"] as? String,
            repeatValue: repeatValue,
            lastRunAt: Self.scalarString(row["last_run_at"] ?? row["lastRunAt"]),
            nextRunAt: Self.scalarString(row["next_run_at"] ?? row["nextRunAt"]),
            running: exec.running,
            runningExecutionId: runningExecId,
            lastStatus: lastStatus,
            model: Self.trimmedOrNil(row["model"]),
            provider: Self.trimmedOrNil(row["provider"]),
            skills: Self.stringArrayOrNil(row["skills"]),
            workdir: Self.trimmedOrNil(row["workdir"]),
            timezone: Self.trimmedOrNil(row["timezone"]),
            script: Self.trimmedOrNil(row["script"]),
            noAgent: JSONHelper.bool(row["no_agent"] ?? row["noAgent"]),
            enabledToolsets: Self.stringArrayOrNil(row["enabled_toolsets"] ?? row["enabledToolsets"])
        )
    }

    private static func trimmedOrNil(_ val: Any?) -> String? {
        guard let s = val as? String else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    private static func scalarString(_ val: Any?) -> String? {
        if let s = val as? String, !s.isEmpty { return s }
        if let n = val as? NSNumber { return n.stringValue }
        return nil
    }

    private static func stringArrayOrNil(_ val: Any?) -> [String]? {
        guard let arr = val as? [Any] else { return nil }
        return arr.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    private static func mapOpsAction(_ res: [String: Any], fallbackName: String) -> OpsActionRunResult {
        let rawMsg = JSONHelper.str(res["message"] ?? res["detail"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let rawErr = JSONHelper.str(res["error"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let msg = rawMsg.isEmpty ? nil : Self.scrubSecrets(rawMsg)
        let err = rawErr.isEmpty ? nil : Self.scrubSecrets(rawErr)
        let actionId = JSONHelper.str(res["action_id"] ?? res["actionId"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let archive = JSONHelper.str(res["archive"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let name = JSONHelper.str(res["name"]).isEmpty ? (JSONHelper.str(res["action"]).isEmpty ? fallbackName : JSONHelper.str(res["action"])) : JSONHelper.str(res["name"])
        return OpsActionRunResult(
            ok: JSONHelper.bool(res["ok"]) != false && err == nil,
            name: name,
            pid: JSONHelper.int(res["pid"]),
            actionId: actionId.isEmpty ? nil : actionId,
            archive: archive.isEmpty ? nil : archive,
            alreadyRunning: JSONHelper.bool(res["already_running"] ?? res["alreadyRunning"]) == true,
            message: msg,
            error: err
        )
    }

    private static func mapQRStatus(_ platform: ChannelQRPlatform, pairingId: String, res: [String: Any]) -> ChannelQRStatusResult {
        let returnedPid = JSONHelper.str(res["pairing_id"] ?? res["pairingId"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let status = JSONHelper.str(res["status"]).trimmingCharacters(in: .whitespacesAndNewlines)
        let rawErr = Self.trimmedOrNil(res["error"])
        return ChannelQRStatusResult(
            platform: platform,
            pairingId: returnedPid.isEmpty ? pairingId : returnedPid,
            status: status.isEmpty ? "waiting" : status,
            qrPayload: Self.trimmedOrNil(res["qr_payload"] ?? res["qrPayload"]),
            expiresAt: Self.trimmedOrNil(res["expires_at"] ?? res["expiresAt"]),
            botUsername: Self.trimmedOrNil(res["bot_username"] ?? res["botUsername"]),
            ownerUserId: Self.trimmedOrNil(res["owner_user_id"] ?? res["ownerUserId"]),
            mode: Self.trimmedOrNil(res["mode"]),
            allowedUsers: Self.trimmedOrNil(res["allowed_users"] ?? res["allowedUsers"]),
            accountId: Self.trimmedOrNil(res["account_id"] ?? res["accountId"]),
            accountName: Self.trimmedOrNil(res["account_name"] ?? res["accountName"]),
            accountPhone: Self.trimmedOrNil(res["account_phone"] ?? res["accountPhone"]),
            error: rawErr.map { Self.scrubSecrets($0) },
            deepLink: HermesValidation.safeExternalHTTPURL(JSONHelper.str(res["deep_link"] ?? res["deepLink"]))?.absoluteString,
            suggestedUsername: Self.trimmedOrNil(res["suggested_username"] ?? res["suggestedUsername"])
        )
    }

    // MARK: - Cron & Blueprints

    public func listCronJobs(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> [CronJobItem] {
        let pq = Self.profileQuery(profile)
        let raw = try await dashboardRequestAny(accountId: accountId, baseURL: baseURL, path: "/api/cron/jobs?\(pq)", proxy: proxy)
        let rows: [Any] = (raw as? [Any]) ?? JSONHelper.array(JSONHelper.dict(raw)["jobs"])
        return rows.compactMap { Self.mapCronJob(JSONHelper.dict($0)) }
    }

    public func listCronTargets(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> [CronDeliveryTarget] {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/cron/delivery-targets?\(pq)", proxy: proxy)
        return JSONHelper.array(res["targets"]).map { raw in
            let row = JSONHelper.dict(raw)
            let tid = JSONHelper.str(row["id"]).isEmpty ? "local" : JSONHelper.str(row["id"])
            let name = JSONHelper.str(row["name"]).isEmpty ? tid : JSONHelper.str(row["name"])
            return CronDeliveryTarget(
                id: tid,
                name: name,
                homeTargetSet: JSONHelper.bool(row["home_target_set"]) != false,
                homeEnvVar: row["home_env_var"] as? String
            )
        }
    }

    public func listCronRuns(accountId: String, baseURL: String, profile: String, jobId: String, limit: Int = 20, proxy: ProxyConfig = ProxyConfig()) async throws -> [CronJobRun] {
        let safeId = try SkillsToolsMCPValidation.assertSafeSegment(jobId, label: "定时任务 ID")
        let clamped = max(1, min(100, limit))
        let query = Self.profileQuery(profile, extra: [URLQueryItem(name: "limit", value: String(clamped))])
        let encoded = safeId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeId
        let raw = try await dashboardRequestAny(accountId: accountId, baseURL: baseURL, path: "/api/cron/jobs/\(encoded)/runs?\(query)", proxy: proxy)
        let rows: [Any] = (raw as? [Any]) ?? JSONHelper.array(JSONHelper.dict(raw)["runs"])
        return rows.enumerated().map { idx, item in
            let row = JSONHelper.dict(item)
            let rid = JSONHelper.str(row["id"])
            let statusStr = JSONHelper.str(row["status"])
            let status: String
            if !statusStr.isEmpty { status = statusStr }
            else if JSONHelper.bool(row["success"]) == true { status = "success" }
            else if JSONHelper.bool(row["success"]) == false || !JSONHelper.str(row["error"]).isEmpty { status = "failed" }
            else if JSONHelper.bool(row["scheduler_owned"]) == true { status = "running" }
            else if row["ended_at"] != nil { status = "finished" }
            else { status = "unknown" }
            let summary = Self.trimmedOrNil(row["summary"]) ?? Self.trimmedOrNil(row["output"]) ?? Self.trimmedOrNil(row["preview"]) ?? Self.trimmedOrNil(row["title"])
            return CronJobRun(
                id: rid.isEmpty ? "run-\(idx)" : rid,
                startedAt: Self.scalarString(row["started_at"] ?? row["startedAt"]),
                finishedAt: Self.scalarString(row["finished_at"] ?? row["finishedAt"] ?? row["ended_at"]),
                status: status,
                summary: summary,
                error: Self.trimmedOrNil(row["error"]),
                durationMs: JSONHelper.double(row["duration_ms"])
            )
        }
    }

    public func createCronJob(accountId: String, baseURL: String, profile: String, draft: CronJobDraft, proxy: ProxyConfig = ProxyConfig()) async throws -> CronJobItem {
        let schedule = draft.schedule.trimmingCharacters(in: .whitespacesAndNewlines)
        let prompt = draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let script = draft.script.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !schedule.isEmpty else { throw HermesError(message: "请填写定时周期", statusCode: 400) }
        guard !prompt.isEmpty || (draft.noAgent && !script.isEmpty) else {
            throw HermesError(message: draft.noAgent ? "仅脚本模式需要填写脚本路径或命令" : "请填写定时周期与任务提示词", statusCode: 400)
        }
        var body: [String: Any] = [
            "name": draft.name.trimmingCharacters(in: .whitespacesAndNewlines),
            "schedule": schedule,
            "prompt": prompt,
            "deliver": draft.deliver.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "local" : draft.deliver.trimmingCharacters(in: .whitespacesAndNewlines),
            "paused": draft.paused
        ]
        let rep = draft.repeatValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if !rep.isEmpty {
            if let repInt = Int(rep) { body["repeat"] = repInt } else { body["repeat"] = rep }
        }
        if !draft.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { body["model"] = draft.model.trimmingCharacters(in: .whitespacesAndNewlines) }
        if !draft.provider.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { body["provider"] = draft.provider.trimmingCharacters(in: .whitespacesAndNewlines) }
        if !draft.skills.isEmpty { body["skills"] = draft.skills }
        if !draft.workdir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { body["workdir"] = draft.workdir.trimmingCharacters(in: .whitespacesAndNewlines) }
        if !draft.timezone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { body["timezone"] = draft.timezone.trimmingCharacters(in: .whitespacesAndNewlines) }
        if !script.isEmpty { body["script"] = script }
        if draft.noAgent { body["no_agent"] = true }
        if let toolsets = draft.enabledToolsets { body["enabled_toolsets"] = toolsets }

        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/cron/jobs?\(pq)", method: "POST", body: body, proxy: proxy)
        if let err = CronStateHelper.writeError(receipt: res, action: .create) { throw HermesError(message: err) }
        guard let mapped = Self.mapCronJob(JSONHelper.dict(res["job"] ?? res)) else {
            throw HermesError(message: "网关未返回有效的定时任务 ID", statusCode: 502)
        }
        return mapped
    }

    public func updateCronJob(accountId: String, baseURL: String, profile: String, jobId: String, draft: CronJobDraft, proxy: ProxyConfig = ProxyConfig()) async throws -> CronJobItem {
        let safeId = try SkillsToolsMCPValidation.assertSafeSegment(jobId, label: "定时任务 ID")
        var updates: [String: Any] = [
            "name": draft.name.trimmingCharacters(in: .whitespacesAndNewlines),
            "enabled": !draft.paused,
            "no_agent": draft.noAgent
        ]
        let sched = draft.schedule.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sched.isEmpty { updates["schedule"] = sched }
        let prompt = draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !prompt.isEmpty || draft.noAgent { updates["prompt"] = prompt }
        let deliver = draft.deliver.trimmingCharacters(in: .whitespacesAndNewlines)
        if !deliver.isEmpty { updates["deliver"] = deliver }

        func putOptional(_ val: String, key: String) {
            let t = val.trimmingCharacters(in: .whitespacesAndNewlines)
            updates[key] = t.isEmpty ? NSNull() : t
        }
        putOptional(draft.model, key: "model")
        putOptional(draft.provider, key: "provider")
        putOptional(draft.workdir, key: "workdir")
        putOptional(draft.timezone, key: "timezone")
        putOptional(draft.script, key: "script")
        updates["skills"] = draft.skills
        updates["enabled_toolsets"] = draft.enabledToolsets ?? NSNull()

        let pq = Self.profileQuery(profile)
        let encoded = safeId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeId
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/cron/jobs/\(encoded)?\(pq)", method: "PUT", body: ["updates": updates], proxy: proxy)
        if let err = CronStateHelper.writeError(receipt: res, action: .update, expectedJobId: safeId) { throw HermesError(message: err) }
        guard let mapped = Self.mapCronJob(JSONHelper.dict(res["job"] ?? res)) else {
            throw HermesError(message: "网关未返回有效的定时任务 ID", statusCode: 502)
        }
        return mapped
    }

    public func toggleCronJob(accountId: String, baseURL: String, profile: String, jobId: String, pause: Bool, proxy: ProxyConfig = ProxyConfig()) async throws {
        let safeId = try SkillsToolsMCPValidation.assertSafeSegment(jobId, label: "定时任务 ID")
        let action: CronWriteAction = pause ? .pause : .resume
        let pq = Self.profileQuery(profile)
        let encoded = safeId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeId
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/cron/jobs/\(encoded)/\(action.rawValue)?\(pq)", method: "POST", body: [:], proxy: proxy)
        if let err = CronStateHelper.writeError(receipt: res, action: action, expectedJobId: safeId) { throw HermesError(message: err) }
    }

    public func runCronJob(accountId: String, baseURL: String, profile: String, jobId: String, proxy: ProxyConfig = ProxyConfig()) async throws {
        let safeId = try SkillsToolsMCPValidation.assertSafeSegment(jobId, label: "定时任务 ID")
        let pq = Self.profileQuery(profile)
        let encoded = safeId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeId
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/cron/jobs/\(encoded)/trigger?\(pq)", method: "POST", body: [:], timeoutSeconds: 600, proxy: proxy)
        if let err = CronStateHelper.writeError(receipt: res, action: .run, expectedJobId: safeId) { throw HermesError(message: err) }
    }

    public func cancelCronJob(accountId: String, baseURL: String, profile: String, jobId: String, proxy: ProxyConfig = ProxyConfig()) async throws -> CronCancelResult {
        let safeId = try SkillsToolsMCPValidation.assertSafeSegment(jobId, label: "定时任务 ID")
        let pq = Self.profileQuery(profile)
        let encoded = safeId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeId
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/cron/jobs/\(encoded)/cancel?\(pq)", method: "POST", body: [:], proxy: proxy)
        if let err = CronStateHelper.writeError(receipt: res, action: .cancel, expectedJobId: safeId) { throw HermesError(message: err) }
        return CronCancelResult(
            cancelled: JSONHelper.bool(res["cancelled"]) == true,
            detail: Self.trimmedOrNil(res["detail"]),
            executionId: res["execution_id"] as? String,
            jobId: Self.trimmedOrNil(res["job_id"]) ?? safeId
        )
    }

    public func deleteCronJob(accountId: String, baseURL: String, profile: String, jobId: String, proxy: ProxyConfig = ProxyConfig()) async throws {
        let safeId = try SkillsToolsMCPValidation.assertSafeSegment(jobId, label: "定时任务 ID")
        let pq = Self.profileQuery(profile)
        let encoded = safeId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeId
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/cron/jobs/\(encoded)?\(pq)", method: "DELETE", proxy: proxy)
        if let err = CronStateHelper.writeError(receipt: res, action: .delete, expectedJobId: safeId) { throw HermesError(message: err) }
    }

    public func listCronBlueprints(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> [CronBlueprint] {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/cron/blueprints?\(pq)", proxy: proxy)
        return JSONHelper.array(res["blueprints"]).compactMap { raw -> CronBlueprint? in
            let row = JSONHelper.dict(raw)
            let key = JSONHelper.str(row["key"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty else { return nil }
            let fields = JSONHelper.array(row["fields"]).compactMap { rawF -> CronBlueprintField? in
                let f = JSONHelper.dict(rawF)
                let name = JSONHelper.str(f["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty, name != "__proto__", name != "constructor", name != "prototype" else { return nil }
                return CronBlueprintField(
                    name: name,
                    type: JSONHelper.str(f["type"]).isEmpty ? "text" : JSONHelper.str(f["type"]),
                    label: JSONHelper.str(f["label"]).isEmpty ? name : JSONHelper.str(f["label"]),
                    defaultValue: Self.scalarString(f["default"]),
                    options: JSONHelper.array(f["options"]).compactMap { $0 as? String },
                    optional: JSONHelper.bool(f["optional"]) ?? false,
                    strict: JSONHelper.bool(f["strict"]),
                    help: JSONHelper.str(f["help"])
                )
            }
            let src = JSONHelper.str(row["source"])
            return CronBlueprint(
                key: key,
                title: JSONHelper.str(row["title"]).isEmpty ? key : JSONHelper.str(row["title"]),
                description: JSONHelper.str(row["description"]),
                category: JSONHelper.str(row["category"]),
                tags: JSONHelper.array(row["tags"]).compactMap { $0 as? String },
                fields: fields,
                command: JSONHelper.str(row["command"]),
                appUrl: HermesValidation.safeExternalHTTPURL(JSONHelper.str(row["appUrl"] ?? row["app_url"]))?.absoluteString ?? "",
                source: (src == "builtin" || src == "plugin") ? src : nil,
                plugin: row["plugin"] as? String
            )
        }
    }

    public func instantiateCronBlueprint(accountId: String, baseURL: String, profile: String, blueprint: String, values: [String: String], proxy: ProxyConfig = ProxyConfig()) async throws -> CronJobItem {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/cron/blueprints/instantiate?\(pq)",
            method: "POST",
            body: ["blueprint": blueprint, "values": values],
            proxy: proxy
        )
        if let err = CronStateHelper.writeError(receipt: res, action: .blueprint) { throw HermesError(message: err) }
        guard let mapped = Self.mapCronJob(JSONHelper.dict(res["job"] ?? res)) else {
            throw HermesError(message: "网关未返回有效的定时任务 ID", statusCode: 502)
        }
        return mapped
    }

    // MARK: - Messaging Channels, QR Onboarding & Pairings

    public func listMessagingChannels(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> [GatewayChannelItem] {
        let pq = Self.profileQuery(profile)
        let raw = try await dashboardRequestAny(accountId: accountId, baseURL: baseURL, path: "/api/messaging/platforms?\(pq)", proxy: proxy)
        let rows: [Any] = (raw as? [Any]) ?? JSONHelper.array(JSONHelper.dict(raw)["platforms"])
        return rows.compactMap { item -> GatewayChannelItem? in
            let row = JSONHelper.dict(item)
            let cid = JSONHelper.str(row["id"]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cid.isEmpty else { return nil }
            let envKeys = JSONHelper.array(row["env_keys"] ?? row["env_vars"]).compactMap { rawEnv -> GatewayChannelEnvField? in
                if let s = rawEnv as? String, !s.isEmpty {
                    return GatewayChannelEnvField(key: s, configured: false)
                }
                let e = JSONHelper.dict(rawEnv)
                let k = JSONHelper.str(e["key"]).isEmpty ? JSONHelper.str(e["name"]) : JSONHelper.str(e["key"])
                guard !k.isEmpty else { return nil }
                let label = Self.trimmedOrNil(e["label"] ?? e["prompt"] ?? e["description"])
                return GatewayChannelEnvField(
                    key: k,
                    configured: JSONHelper.bool(e["configured"] ?? e["is_set"] ?? e["set"]) ?? false,
                    label: label
                )
            }
            let canEdit = Self.editableChannels.contains(cid)
                && JSONHelper.bool(row["relay_exclusive"]) != true
                && JSONHelper.bool(row["disabled_by_relay"]) != true
            return GatewayChannelItem(
                id: cid,
                name: JSONHelper.str(row["name"]).isEmpty ? cid : JSONHelper.str(row["name"]),
                enabled: JSONHelper.bool(row["enabled"]) == true,
                configured: JSONHelper.bool(row["configured"]) == true,
                state: JSONHelper.str(row["state"]),
                canEdit: canEdit,
                envKeys: envKeys
            )
        }
    }

    public func saveMessagingChannelConfig(
        accountId: String,
        baseURL: String,
        profile: String,
        channel: String,
        enabled: Bool?,
        env: [String: String],
        clearEnv: [String] = [],
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> MessagingChannelSaveResult {
        guard Self.editableChannels.contains(channel) else {
            throw HermesError(message: "此渠道目前不可在客户端修改", statusCode: 400)
        }
        var cleanEnv: [String: String] = [:]
        for (k, v) in env {
            let trimmedKey = k.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedVal = v.trimmingCharacters(in: .whitespacesAndNewlines)
            if SkillsToolsMCPValidation.isValidEnvKey(trimmedKey), !trimmedVal.isEmpty {
                cleanEnv[trimmedKey] = trimmedVal
            }
        }
        let secrets = Array(cleanEnv.values)
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        var body: [String: Any] = ["env": cleanEnv, "profile": effectiveProfile]
        if let enabled { body["enabled"] = enabled }
        if !clearEnv.isEmpty { body["clear_env"] = clearEnv }

        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/messaging/platforms/\(channel)?\(pq)",
            method: "PUT",
            body: body,
            proxy: proxy,
            redactSecrets: secrets
        )
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            let detail = Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]), extraSecrets: secrets)
            throw HermesError(message: detail.isEmpty ? "网关未保存凭据配置" : detail)
        }
        var live: MessagingLiveApply?
        if let rawLive = res["live"] as? [String: Any] {
            let d = Self.scrubSecrets(JSONHelper.str(rawLive["detail"]), extraSecrets: secrets)
            live = MessagingLiveApply(
                applied: JSONHelper.bool(rawLive["applied"]) ?? false,
                state: rawLive["state"] as? String,
                detail: d.isEmpty ? nil : d
            )
        }
        return MessagingChannelSaveResult(
            ok: JSONHelper.bool(res["ok"]) != false,
            platform: Self.trimmedOrNil(res["platform"]),
            hotServed: JSONHelper.bool(res["hot_served"] ?? res["hotServed"]),
            live: live
        )
    }

    public func testMessagingChannel(accountId: String, baseURL: String, profile: String, channel: String, proxy: ProxyConfig = ProxyConfig()) async throws -> MessagingChannelTestResult {
        guard Self.editableChannels.contains(channel) else {
            throw HermesError(message: "此渠道目前不可在客户端测试", statusCode: 400)
        }
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/messaging/platforms/\(channel)/test?\(pq)", method: "POST", body: [:], proxy: proxy)
        return MessagingChannelTestResult(
            ok: JSONHelper.bool(res["ok"]) == true,
            state: Self.trimmedOrNil(res["state"]),
            message: Self.trimmedOrNil(res["message"]),
            authPosture: Self.trimmedOrNil(res["auth_posture"] ?? res["authPosture"])
        )
    }

    public func startChannelQROnboarding(
        accountId: String,
        baseURL: String,
        profile: String,
        platform: ChannelQRPlatform,
        mode: String = "bot",
        allowedUsers: String = "",
        resetSession: Bool = false,
        botName: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ChannelQRStatusResult {
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        let body: [String: Any]
        if platform == .whatsapp {
            body = [
                "mode": mode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "bot" : mode.trimmingCharacters(in: .whitespacesAndNewlines),
                "allowed_users": allowedUsers.trimmingCharacters(in: .whitespacesAndNewlines),
                "profile": effectiveProfile,
                "reset_session": resetSession
            ]
        } else {
            var tg: [String: Any] = [:]
            if let bn = botName?.trimmingCharacters(in: .whitespacesAndNewlines), !bn.isEmpty {
                tg["bot_name"] = bn
            }
            body = tg
        }
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/messaging/\(platform.rawValue)/onboarding/start?\(pq)",
            method: "POST",
            body: body,
            timeoutSeconds: 25,
            proxy: proxy
        )
        let pid = JSONHelper.str(res["pairing_id"] ?? res["pairingId"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pid.isEmpty else {
            throw HermesError(message: "网关未返回扫码引导会话 ID", statusCode: 502)
        }
        return Self.mapQRStatus(platform, pairingId: pid, res: res)
    }

    public func getChannelQROnboardingStatus(accountId: String, baseURL: String, platform: ChannelQRPlatform, pairingId: String, proxy: ProxyConfig = ProxyConfig()) async throws -> ChannelQRStatusResult {
        let safePid = try SkillsToolsMCPValidation.assertSafeSegment(pairingId, label: "扫码引导会话 ID")
        let encoded = safePid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safePid
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/messaging/\(platform.rawValue)/onboarding/\(encoded)", proxy: proxy)
        return Self.mapQRStatus(platform, pairingId: safePid, res: res)
    }

    public func applyChannelQROnboarding(
        accountId: String,
        baseURL: String,
        profile: String,
        platform: ChannelQRPlatform,
        pairingId: String,
        allowedUserIds: [String],
        mode: String?,
        allowedUsers: String?,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> ChannelQRApplyResult {
        let safePid = try SkillsToolsMCPValidation.assertSafeSegment(pairingId, label: "扫码引导会话 ID")
        let effectiveProfile = profile.isEmpty ? "default" : profile
        let pq = Self.profileQuery(effectiveProfile)
        var body: [String: Any] = ["profile": effectiveProfile]
        if platform == .telegram {
            let numericIds = allowedUserIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
            guard !numericIds.isEmpty else {
                throw HermesError(message: "请至少填写一个数字形式的 Telegram 用户 ID", statusCode: 400)
            }
            body["allowed_user_ids"] = numericIds
        } else {
            if let mode { body["mode"] = mode.trimmingCharacters(in: .whitespacesAndNewlines) }
            if let allowedUsers { body["allowed_users"] = allowedUsers.trimmingCharacters(in: .whitespacesAndNewlines) }
        }
        let encoded = safePid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safePid
        let res = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/messaging/\(platform.rawValue)/onboarding/\(encoded)/apply?\(pq)",
            method: "POST",
            body: body,
            timeoutSeconds: 25,
            proxy: proxy
        )
        if JSONHelper.bool(res["ok"]) == false {
            let detail = Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]))
            throw HermesError(message: detail.isEmpty ? "保存扫码引导配置失败" : detail)
        }
        let detailRaw = Self.trimmedOrNil(res["detail"] ?? res["message"])
        return ChannelQRApplyResult(
            ok: true,
            platform: platform,
            botUsername: Self.trimmedOrNil(res["bot_username"] ?? res["botUsername"]),
            needsRestart: JSONHelper.bool(res["needs_restart"] ?? res["needsRestart"]),
            restartStarted: JSONHelper.bool(res["restart_started"] ?? res["restartStarted"]),
            detail: detailRaw.map { Self.scrubSecrets($0) }
        )
    }

    public func cancelChannelQROnboarding(accountId: String, baseURL: String, platform: ChannelQRPlatform, pairingId: String, proxy: ProxyConfig = ProxyConfig()) async throws {
        let safePid = try SkillsToolsMCPValidation.assertSafeSegment(pairingId, label: "扫码引导会话 ID")
        let encoded = safePid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safePid
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/messaging/\(platform.rawValue)/onboarding/\(encoded)", method: "DELETE", proxy: proxy)
        if JSONHelper.bool(res["ok"]) == false {
            let detail = Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]))
            throw HermesError(message: detail.isEmpty ? "取消扫码引导失败" : detail)
        }
    }

    public func listPairings(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> [PairingItem] {
        let pq = Self.profileQuery(profile)
        let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/pairing?\(pq)", proxy: proxy)
        var combined: [([String: Any], String)] = []
        for row in JSONHelper.array(data["pending"]) { combined.append((JSONHelper.dict(row), "pending")) }
        for row in JSONHelper.array(data["approved"]) { combined.append((JSONHelper.dict(row), "approved")) }
        for row in JSONHelper.array(data["requests"] ?? data["items"]) { combined.append((JSONHelper.dict(row), "pending")) }
        return combined.compactMap { row, fallbackStatus in
            let platform = JSONHelper.str(row["platform"]).trimmingCharacters(in: .whitespacesAndNewlines)
            let userId = JSONHelper.str(row["user_id"]).isEmpty ? JSONHelper.str(row["userId"]) : JSONHelper.str(row["user_id"])
            let reqId = Self.trimmedOrNil(row["request_id"])
            let code = Self.trimmedOrNil(row["code"])
            guard !platform.isEmpty, (!userId.isEmpty || reqId != nil || code != nil) else { return nil }
            let status = JSONHelper.str(row["status"])
            return PairingItem(
                platform: platform,
                userId: userId,
                username: Self.trimmedOrNil(row["user_name"] ?? row["username"] ?? row["name"]),
                code: code,
                requestId: reqId,
                status: status.isEmpty ? fallbackStatus : status,
                requestedAt: Self.scalarString(row["requested_at"] ?? row["created_at"])
            )
        }
    }

    public func approvePairing(accountId: String, baseURL: String, profile: String, platform: String, requestId: String?, code: String?, proxy: ProxyConfig = ProxyConfig()) async throws {
        let cleanPlatform = platform.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPlatform.isEmpty else { throw HermesError(message: "缺少渠道名称", statusCode: 400) }
        let rid = requestId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let c = code?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !rid.isEmpty || !c.isEmpty else { throw HermesError(message: "缺少配对请求编号", statusCode: 400) }
        var body: [String: Any] = ["platform": cleanPlatform, "profile": profile.isEmpty ? "default" : profile]
        if !rid.isEmpty { body["request_id"] = rid } else { body["code"] = c }
        _ = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/pairing/approve", method: "POST", body: body, proxy: proxy)
    }

    public func revokePairing(accountId: String, baseURL: String, profile: String, platform: String, userId: String, proxy: ProxyConfig = ProxyConfig()) async throws {
        let cleanPlatform = platform.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanUser = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPlatform.isEmpty, !cleanUser.isEmpty else { throw HermesError(message: "缺少渠道或用户 ID", statusCode: 400) }
        _ = try await dashboardRequest(
            accountId: accountId,
            baseURL: baseURL,
            path: "/api/pairing/revoke",
            method: "POST",
            body: ["platform": cleanPlatform, "user_id": cleanUser, "profile": profile.isEmpty ? "default" : profile],
            proxy: proxy
        )
    }

    // MARK: - Webhooks & MoA

    private static func mapWebhook(_ raw: Any, allowSecret: Bool = false) -> WebhookSubscription? {
        let row = JSONHelper.dict(raw)
        let name = JSONHelper.str(row["name"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return nil }
        let returnedSecret = allowSecret ? Self.trimmedOrNil(row["secret"]) : nil
        let secretSet = JSONHelper.bool(row["secret_set"] ?? row["secretSet"]) ?? (returnedSecret != nil)
        return WebhookSubscription(
            name: name,
            description: JSONHelper.str(row["description"]),
            events: JSONHelper.array(row["events"]).compactMap { $0 as? String },
            deliver: JSONHelper.str(row["deliver"]),
            deliverOnly: JSONHelper.bool(row["deliver_only"] ?? row["deliverOnly"]) ?? false,
            prompt: JSONHelper.str(row["prompt"]),
            script: JSONHelper.str(row["script"]),
            skills: JSONHelper.array(row["skills"]).compactMap { $0 as? String },
            createdAt: Self.trimmedOrNil(row["created_at"] ?? row["createdAt"]),
            url: JSONHelper.str(row["url"]),
            signature: Self.trimmedOrNil(row["signature"]),
            secretSet: secretSet,
            enabled: JSONHelper.bool(row["enabled"]) != false,
            returnedSecret: returnedSecret
        )
    }

    public func listWebhooks(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> WebhooksView {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/webhooks?\(pq)", proxy: proxy)
        let rawSubs = JSONHelper.array(res["subscriptions"] ?? res["webhooks"] ?? res["items"])
        return WebhooksView(
            enabled: JSONHelper.bool(res["enabled"]) ?? false,
            baseUrl: JSONHelper.str(res["base_url"] ?? res["baseUrl"]),
            subscriptions: rawSubs.compactMap { Self.mapWebhook($0, allowSecret: false) }
        )
    }

    public func enableWebhooks(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> WebhookEnableResult {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/webhooks/enable?\(pq)", method: "POST", body: [:], proxy: proxy)
        let ok = JSONHelper.bool(res["ok"]) != false
        return WebhookEnableResult(
            ok: ok,
            enabled: JSONHelper.bool(res["enabled"]) ?? ok,
            needsRestart: JSONHelper.bool(res["needs_restart"] ?? res["needsRestart"]) ?? false,
            restartStarted: JSONHelper.bool(res["restart_started"] ?? res["restartStarted"]) ?? false
        )
    }

    public func createWebhook(accountId: String, baseURL: String, profile: String, draft: WebhookDraft, proxy: ProxyConfig = ProxyConfig()) async throws -> WebhookSubscription {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(draft.name, label: "Webhook 名称")
        var body: [String: Any] = ["name": safeName]
        if !draft.description.isEmpty { body["description"] = draft.description }
        if !draft.events.isEmpty { body["events"] = draft.events }
        if !draft.prompt.isEmpty { body["prompt"] = draft.prompt }
        if !draft.script.isEmpty { body["script"] = draft.script }
        if !draft.skills.isEmpty { body["skills"] = draft.skills }
        if !draft.deliver.isEmpty { body["deliver"] = draft.deliver }
        if draft.deliverOnly { body["deliver_only"] = true }
        if !draft.deliverChatId.isEmpty { body["deliver_chat_id"] = draft.deliverChatId }
        let secret = draft.secret.trimmingCharacters(in: .whitespacesAndNewlines)
        if !secret.isEmpty { body["secret"] = secret }
        if !draft.signature.isEmpty { body["signature"] = draft.signature }

        let pq = Self.profileQuery(profile)
        let secrets = secret.isEmpty ? [] : [secret]
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/webhooks?\(pq)", method: "POST", body: body, proxy: proxy, redactSecrets: secrets)
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            let msg = Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]), extraSecrets: secrets)
            throw HermesError(message: msg.isEmpty ? "创建 Webhook 订阅失败" : msg)
        }
        var subDict = JSONHelper.dict(res["subscription"] ?? res["webhook"] ?? res)
        if JSONHelper.str(subDict["name"]).isEmpty { subDict["name"] = safeName }
        if let topSecret = res["secret"] as? String, !topSecret.isEmpty { subDict["secret"] = topSecret }
        return Self.mapWebhook(subDict, allowSecret: true) ?? WebhookSubscription(name: safeName)
    }

    public func toggleWebhookEnabled(accountId: String, baseURL: String, profile: String, name: String, enabled: Bool, proxy: ProxyConfig = ProxyConfig()) async throws -> Bool {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "Webhook 名称")
        let pq = Self.profileQuery(profile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/webhooks/\(encoded)/enabled?\(pq)", method: "PUT", body: ["enabled": enabled], proxy: proxy)
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            throw HermesError(message: Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"])))
        }
        return JSONHelper.bool(res["enabled"]) ?? enabled
    }

    public func deleteWebhook(accountId: String, baseURL: String, profile: String, name: String, proxy: ProxyConfig = ProxyConfig()) async throws {
        let safeName = try SkillsToolsMCPValidation.assertSafeSegment(name, label: "Webhook 名称")
        let pq = Self.profileQuery(profile)
        let encoded = safeName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? safeName
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/webhooks/\(encoded)?\(pq)", method: "DELETE", proxy: proxy)
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            throw HermesError(message: Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"])))
        }
    }

    public func getMoAConfig(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> MoAConfig {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/model/moa?\(pq)", proxy: proxy)
        return MoAConfigCodec.parseConfig(res["config"] ?? res)
    }

    public func saveMoAConfig(accountId: String, baseURL: String, profile: String, config: MoAConfig, proxy: ProxyConfig = ProxyConfig()) async throws -> MoAConfig {
        let pq = Self.profileQuery(profile)
        let body = MoAConfigCodec.serializeConfig(config)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/model/moa?\(pq)", method: "PUT", body: body, proxy: proxy)
        if JSONHelper.bool(res["ok"]) == false || JSONHelper.bool(res["success"]) == false {
            let msg = Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]))
            throw HermesError(message: msg.isEmpty ? "保存 MoA 配置失败" : msg)
        }
        return MoAConfigCodec.parseConfig(res["config"] ?? res)
    }

    // MARK: - Operations, Logs & Online Update

    public func getSystemStats(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> SystemStats {
        let pq = Self.profileQuery(profile)
        let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/system/stats?\(pq)", proxy: proxy)
        let loadAvg = JSONHelper.array(data["load_avg"] ?? data["loadAvg"]).compactMap { JSONHelper.double($0) }
        let mem: SystemMemoryStats? = (data["memory"] as? [String: Any]).map { m in
            SystemMemoryStats(total: JSONHelper.int(m["total"]) ?? 0, available: JSONHelper.int(m["available"]) ?? 0, used: JSONHelper.int(m["used"]) ?? 0, percent: JSONHelper.double(m["percent"]) ?? 0)
        }
        let disk: SystemDiskStats? = (data["disk"] as? [String: Any]).map { d in
            SystemDiskStats(total: JSONHelper.int(d["total"]) ?? 0, used: JSONHelper.int(d["used"]) ?? 0, free: JSONHelper.int(d["free"]) ?? 0, percent: JSONHelper.double(d["percent"]) ?? 0)
        }
        let proc: SystemProcessStats? = (data["process"] as? [String: Any]).map { p in
            SystemProcessStats(pid: JSONHelper.int(p["pid"]) ?? 0, rss: JSONHelper.int(p["rss"]) ?? 0, createTime: JSONHelper.double(p["create_time"] ?? p["createTime"]) ?? 0, numThreads: JSONHelper.int(p["num_threads"] ?? p["numThreads"]) ?? 0)
        }
        return SystemStats(
            platform: JSONHelper.str(data["platform"]).isEmpty ? JSONHelper.str(data["system"]) : JSONHelper.str(data["platform"]),
            release: JSONHelper.str(data["release"]),
            version: JSONHelper.str(data["version"]),
            platformLabel: Self.trimmedOrNil(data["platform_label"] ?? data["platformLabel"]),
            arch: JSONHelper.str(data["arch"]),
            hostname: JSONHelper.str(data["hostname"]),
            pythonVersion: JSONHelper.str(data["python_version"] ?? data["pythonVersion"]),
            hermesVersion: JSONHelper.str(data["hermes_version"] ?? data["hermesVersion"]),
            cpuCount: JSONHelper.int(data["cpu_count"] ?? data["cpuCount"]) ?? 0,
            cpuPercent: JSONHelper.double(data["cpu_percent"] ?? data["cpuPercent"]),
            loadAvg: loadAvg,
            uptimeSeconds: JSONHelper.double(data["uptime_seconds"] ?? data["uptimeSeconds"]),
            memory: mem,
            disk: disk,
            process: proc
        )
    }

    public func getConfigIssues(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> [ConfigIssue] {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/config/issues?\(pq)", proxy: proxy)
        return JSONHelper.array(res["issues"]).compactMap { raw -> ConfigIssue? in
            let item = JSONHelper.dict(raw)
            let msg = Self.scrubSecrets(JSONHelper.str(item["message"]).trimmingCharacters(in: .whitespacesAndNewlines))
            guard !msg.isEmpty else { return nil }
            let hint = Self.scrubSecrets(JSONHelper.str(item["hint"]).trimmingCharacters(in: .whitespacesAndNewlines))
            let sev = JSONHelper.str(item["severity"]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return ConfigIssue(severity: sev.isEmpty ? "warning" : sev, message: msg, hint: hint.isEmpty ? nil : hint)
        }
    }

    public func getCuratorStatus(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> CuratorStatus {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/curator?\(pq)", proxy: proxy)
        return CuratorStatus(
            enabled: JSONHelper.bool(res["enabled"]) != false,
            paused: JSONHelper.bool(res["paused"]) ?? false,
            intervalHours: JSONHelper.double(res["interval_hours"] ?? res["intervalHours"]),
            lastRunAt: Self.scalarString(res["last_run_at"] ?? res["lastRunAt"]),
            minIdleHours: JSONHelper.double(res["min_idle_hours"] ?? res["minIdleHours"]),
            staleAfterDays: JSONHelper.double(res["stale_after_days"] ?? res["staleAfterDays"]),
            archiveAfterDays: JSONHelper.double(res["archive_after_days"] ?? res["archiveAfterDays"])
        )
    }

    public func setCuratorPaused(accountId: String, baseURL: String, profile: String, paused: Bool, proxy: ProxyConfig = ProxyConfig()) async throws -> Bool {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/curator/paused?\(pq)", method: "PUT", body: ["paused": paused], proxy: proxy)
        if JSONHelper.bool(res["ok"]) == false {
            throw HermesError(message: Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"])))
        }
        return JSONHelper.bool(res["paused"]) ?? paused
    }

    public func runCuratorNow(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> GatewayActionSpawnResult {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/curator/run?\(pq)", method: "POST", body: [:], timeoutSeconds: 45, proxy: proxy)
        if JSONHelper.bool(res["ok"]) == false {
            throw HermesError(message: Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"])))
        }
        return GatewayActionSpawnResult(
            ok: true,
            name: Self.trimmedOrNil(res["name"]) ?? "curator-run",
            pid: JSONHelper.int(res["pid"]),
            actionId: Self.trimmedOrNil(res["action_id"] ?? res["actionId"]),
            alreadyRunning: JSONHelper.bool(res["already_running"] ?? res["alreadyRunning"]) ?? false
        )
    }

    public func runDoctor(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> OpsActionRunResult {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/ops/doctor?\(pq)", method: "POST", body: [:], timeoutSeconds: 45, proxy: proxy)
        return Self.mapOpsAction(res, fallbackName: "doctor")
    }

    public func runSecurityAudit(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> OpsActionRunResult {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/ops/security-audit?\(pq)", method: "POST", body: [:], timeoutSeconds: 45, proxy: proxy)
        return Self.mapOpsAction(res, fallbackName: "security-audit")
    }

    public func runBackup(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> OpsActionRunResult {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/ops/backup?\(pq)", method: "POST", body: [:], timeoutSeconds: 45, proxy: proxy)
        return Self.mapOpsAction(res, fallbackName: "backup")
    }

    public func downloadBackup(accountId: String, baseURL: String, profile: String, archive: String, proxy: ProxyConfig = ProxyConfig()) async throws -> WorkspaceBinaryDownload {
        let cleanArchive = archive.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanArchive.isEmpty, !cleanArchive.contains("..") else {
            throw HermesError(message: "备份归档路径无效", statusCode: 400)
        }
        let query = Self.profileQuery(profile, extra: [URLQueryItem(name: "archive", value: cleanArchive)])
        let (data, ct, suggested) = try await dashboardBinaryRequest(accountId: accountId, baseURL: baseURL, path: "/api/ops/backup/download?\(query)", timeoutSeconds: 60, proxy: proxy)
        let filename = BackupArchiveFilenameValidator.sanitizeBackupFilename(suggested ?? cleanArchive)
        return WorkspaceBinaryDownload(data: data, mimeType: ct ?? "application/zip", filename: filename)
    }

    public func restartGateway(accountId: String, baseURL: String, profile: String, proxy: ProxyConfig = ProxyConfig()) async throws -> OpsActionRunResult {
        let pq = Self.profileQuery(profile)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/gateway/restart?\(pq)", method: "POST", body: [:], timeoutSeconds: 25, proxy: proxy)
        return Self.mapOpsAction(res, fallbackName: "gateway-restart")
    }

    public func checkHermesUpdate(accountId: String, baseURL: String, profile: String, force: Bool = false, proxy: ProxyConfig = ProxyConfig()) async throws -> BackendUpdateCheck {
        var extra: [URLQueryItem] = []
        if force { extra.append(URLQueryItem(name: "force", value: "true")) }
        let query = Self.profileQuery(profile, extra: extra)
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/hermes/update/check?\(query)", timeoutSeconds: 30, proxy: proxy)
        let commits = JSONHelper.array(res["commits"]).compactMap { raw -> BackendUpdateCommit? in
            let c = JSONHelper.dict(raw)
            let sha = JSONHelper.str(c["sha"] ?? c["hash"] ?? c["id"])
            let summary = JSONHelper.str(c["summary"] ?? c["message"] ?? c["title"])
            guard !sha.isEmpty || !summary.isEmpty else { return nil }
            return BackendUpdateCommit(sha: sha, summary: summary, author: Self.trimmedOrNil(c["author"]), at: Self.scalarString(c["at"] ?? c["date"] ?? c["timestamp"]))
        }
        return BackendUpdateCheck(
            installMethod: JSONHelper.str(res["install_method"] ?? res["installMethod"]),
            currentVersion: JSONHelper.str(res["current_version"] ?? res["currentVersion"]),
            behind: JSONHelper.int(res["behind"]),
            updateAvailable: JSONHelper.bool(res["update_available"] ?? res["updateAvailable"]) ?? false,
            rollbackTo: Self.trimmedOrNil(res["rollback_to"] ?? res["rollbackTo"]),
            held: Self.trimmedOrNil(res["held"]),
            channel: Self.trimmedOrNil(res["channel"]),
            branch: Self.trimmedOrNil(res["branch"]),
            sourceVersion: Self.trimmedOrNil(res["source_version"] ?? res["sourceVersion"]),
            aheadOfRelease: JSONHelper.bool(res["ahead_of_release"] ?? res["aheadOfRelease"]),
            canApply: JSONHelper.bool(res["can_apply"] ?? res["canApply"]) ?? false,
            updateCommand: Self.trimmedOrNil(res["update_command"] ?? res["updateCommand"]),
            message: Self.trimmedOrNil(res["message"]),
            commits: commits
        )
    }

    public func startHermesUpdate(accountId: String, baseURL: String, force: Bool = false, escalate: Bool = false, actionId: String? = nil, proxy: ProxyConfig = ProxyConfig()) async throws -> UpdateStartResult {
        var body: [String: Any] = [:]
        if force { body["force"] = true }
        if escalate { body["escalate"] = true }
        if let aid = actionId?.trimmingCharacters(in: .whitespacesAndNewlines), !aid.isEmpty { body["action_id"] = aid }
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/hermes/update", method: "POST", body: body, timeoutSeconds: 45, proxy: proxy)
        if JSONHelper.bool(res["ok"]) == false {
            let msg = Self.scrubSecrets(JSONHelper.str(res["message"] ?? res["detail"] ?? res["error"]))
            throw HermesError(message: msg.isEmpty ? "当前环境无法直接应用更新" : msg)
        }
        return UpdateStartResult(
            ok: true,
            name: Self.trimmedOrNil(res["name"]) ?? "hermes-update",
            pid: JSONHelper.int(res["pid"]),
            actionId: Self.trimmedOrNil(res["action_id"] ?? res["actionId"]),
            alreadyRunning: JSONHelper.bool(res["already_running"] ?? res["alreadyRunning"]) == true,
            forced: JSONHelper.bool(res["forced"])
        )
    }

    public func cancelHermesUpdate(accountId: String, baseURL: String, actionId: String? = nil, proxy: ProxyConfig = ProxyConfig()) async throws -> UpdateCancelResult {
        var body: [String: Any] = [:]
        if let aid = actionId?.trimmingCharacters(in: .whitespacesAndNewlines), !aid.isEmpty { body["action_id"] = aid }
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/hermes/update/cancel", method: "POST", body: body, timeoutSeconds: 25, proxy: proxy)
        if JSONHelper.bool(res["ok"]) == false {
            let msg = Self.scrubSecrets(JSONHelper.str(res["detail"] ?? res["message"] ?? res["error"]))
            throw HermesError(message: msg.isEmpty ? "无法取消当前更新任务" : msg)
        }
        return UpdateCancelResult(
            ok: true,
            cancelled: JSONHelper.bool(res["cancelled"]) != false,
            pendingExit: JSONHelper.bool(res["pending_exit"] ?? res["pendingExit"]) ?? false
        )
    }

    public func getHermesUpdateActiveWork(accountId: String, baseURL: String, proxy: ProxyConfig = ProxyConfig()) async throws -> UpdateActiveWorkView {
        let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/hermes/update/active-work", proxy: proxy)
        let summaries = JSONHelper.array(res["active_work"] ?? res["activeWork"]).compactMap { raw -> String? in
            let d = JSONHelper.dict(raw)
            guard !d.isEmpty else { return nil }
            let k = JSONHelper.str(d["kind"] ?? d["type"] ?? d["label"])
            let detail = JSONHelper.str(d["detail"] ?? d["title"] ?? d["id"])
            if !k.isEmpty && !detail.isEmpty { return "\(k): \(detail)" }
            return !detail.isEmpty ? detail : (!k.isEmpty ? k : nil)
        }
        return UpdateActiveWorkView(count: JSONHelper.int(res["count"]) ?? summaries.count, summaries: summaries)
    }

    public func getHermesUpdateReceipt(accountId: String, baseURL: String, proxy: ProxyConfig = ProxyConfig()) async throws -> UpdateReceiptView? {
        do {
            let res = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/hermes/update/receipt", proxy: proxy)
            let summaryDict = res["summary"] as? [String: Any]
            let receiptSummary: GatewayActionReceipt? = summaryDict.map { r in
                let followups = JSONHelper.array(r["followups"]).compactMap { rawF -> GatewayActionFollowup? in
                    let f = JSONHelper.dict(rawF)
                    let step = JSONHelper.str(f["step"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !step.isEmpty else { return nil }
                    return GatewayActionFollowup(step: step, reason: Self.scrubSecrets(JSONHelper.str(f["reason"])))
                }
                return GatewayActionReceipt(
                    outcome: r["outcome"] as? String,
                    startedAt: (r["started_at"] ?? r["startedAt"]) as? String,
                    finishedAt: (r["finished_at"] ?? r["finishedAt"]) as? String,
                    actionId: (r["action_id"] ?? r["actionId"]) as? String,
                    preSha: (r["pre_sha"] ?? r["preSha"]) as? String,
                    postSha: (r["post_sha"] ?? r["postSha"]) as? String,
                    postVersion: (r["post_version"] ?? r["postVersion"]) as? String,
                    fleetStates: JSONHelper.array(r["fleet_states"] ?? r["fleetStates"]).compactMap { $0 as? String },
                    followups: followups,
                    userActionSummary: nil
                )
            }
            let rawObj = res["receipt"] ?? res
            let pretty: String
            if JSONSerialization.isValidJSONObject(rawObj),
               let data = try? JSONSerialization.data(withJSONObject: rawObj, options: [.prettyPrinted, .sortedKeys]),
               let text = String(data: data, encoding: .utf8) {
                pretty = Self.scrubSecrets(text)
            } else {
                pretty = "{}"
            }
            return UpdateReceiptView(summary: receiptSummary, rawPrettyJSON: pretty)
        } catch let err as HermesError where err.statusCode == 404 {
            return nil
        }
    }

    public func readGatewayLogs(
        accountId: String,
        baseURL: String,
        profile: String,
        file: String = "agent",
        lines: Int = 150,
        level: String? = nil,
        component: String? = nil,
        search: String? = nil,
        proxy: ProxyConfig = ProxyConfig()
    ) async throws -> GatewayLogsView {
        let validFiles = ["agent", "gateway", "errors"]
        let safeFile = validFiles.contains(file) ? file : "agent"
        let clampedLines = max(20, min(500, lines))
        var extra = [
            URLQueryItem(name: "file", value: safeFile),
            URLQueryItem(name: "lines", value: String(clampedLines))
        ]
        if let lvl = level?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
           ["DEBUG", "INFO", "WARNING", "WARN", "ERROR", "CRITICAL"].contains(lvl) {
            extra.append(URLQueryItem(name: "level", value: lvl))
        }
        if let comp = component?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           ["gateway", "agent", "tools", "cli", "cron", "gui"].contains(comp) {
            extra.append(URLQueryItem(name: "component", value: comp))
        }
        if let s = search?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
            extra.append(URLQueryItem(name: "search", value: s))
        }
        let query = Self.profileQuery(profile, extra: extra)
        let data = try await dashboardRequest(accountId: accountId, baseURL: baseURL, path: "/api/logs?\(query)", proxy: proxy)
        let returnedFile = JSONHelper.str(data["file"])
        return GatewayLogsView(
            file: returnedFile.isEmpty ? safeFile : returnedFile,
            lines: JSONHelper.array(data["lines"]).compactMap { $0 as? String }
        )
    }
}
