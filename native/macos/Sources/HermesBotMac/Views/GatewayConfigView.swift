import AppKit
import HermesCore
import SwiftUI

// MARK: - Unified Native Gateway Configuration Window / Sheet (Phase 6)

public enum GatewayConfigTab: String, CaseIterable, Identifiable {
    case models
    case auxiliary
    case fallback
    case aliases
    case credentials
    case endpoints
    case oauth
    case quota
    case skills
    case toolsets
    case runtime
    case mcp
    case memory
    case approvals
    case workspace
    case cron
    case channels
    case webhooksMoA
    case operations

    public var id: String { rawValue }

    public func title(l: L10n) -> String {
        switch self {
        case .models: return l.t("模型与推理", "Models & Reasoning")
        case .auxiliary: return l.t("辅助模型", "Auxiliary Models")
        case .fallback: return l.t("回退模型链", "Fallback Chain")
        case .aliases: return l.t("模型别名", "Model Aliases")
        case .credentials: return l.t("供应商凭据与池", "Credentials & Pools")
        case .endpoints: return l.t("自定义端点", "Custom Endpoints")
        case .oauth: return l.t("供应商 OAuth", "Provider OAuth")
        case .quota: return l.t("配额总览", "Quota Overview")
        case .skills: return l.t("Skills 与 Hub", "Skills & Hub")
        case .toolsets: return l.t("工具集与终端", "Toolsets & Terminal")
        case .runtime: return l.t("运行、委派与浏览器", "Runtime & Browser")
        case .mcp: return l.t("MCP 服务", "MCP Servers")
        case .memory: return l.t("记忆与人格", "Memory & Persona")
        case .approvals: return l.t("审批、安全与检查点", "Approvals & Checkpoints")
        case .workspace: return l.t("工作区与托管文件", "Workspace Files")
        case .cron: return l.t("定时任务与蓝图", "Cron & Blueprints")
        case .channels: return l.t("消息渠道与配对", "Channels & Pairings")
        case .webhooksMoA: return l.t("Webhooks 与 MoA", "Webhooks & MoA")
        case .operations: return l.t("运维、日志与更新", "Operations & Logs")
        }
    }

    public var systemImage: String {
        switch self {
        case .models: return "cpu"
        case .auxiliary: return "sparkles.rectangle.stack"
        case .fallback: return "arrow.triangle.branch"
        case .aliases: return "tag"
        case .credentials: return "key.horizontal"
        case .endpoints: return "point.3.connected.trianglepath.dotted"
        case .oauth: return "person.badge.key"
        case .quota: return "gauge.with.dots.needle.67percent"
        case .skills: return "wand.and.stars"
        case .toolsets: return "wrench.and.screwdriver"
        case .runtime: return "slider.horizontal.2.square"
        case .mcp: return "puzzlepiece.extension"
        case .memory: return "brain"
        case .approvals: return "checkmark.shield"
        case .workspace: return "folder"
        case .cron: return "clock.badge.checkmark"
        case .channels: return "bubble.left.and.bubble.right"
        case .webhooksMoA: return "network"
        case .operations: return "stethoscope"
        }
    }
}

public struct GatewayConfigSheet: View {
    @Bindable var store: WorkspaceStore
    @Environment(\.dismiss) private var dismiss

    @State private var selectedBotId: String?
    @State private var selectedTab: GatewayConfigTab = .models

    public init(store: WorkspaceStore, initialBotId: String? = nil, initialTab: GatewayConfigTab = .models) {
        self.store = store
        _selectedBotId = State(initialValue: initialBotId ?? store.selectedBot?.id)
        _selectedTab = State(initialValue: initialTab)
    }

    private var dashboardBots: [BotProfile] {
        store.bots.filter { store.account(for: $0)?.authMode == .dashboard }
    }

    private var activeBot: BotProfile? {
        if let id = selectedBotId, let found = dashboardBots.first(where: { $0.id == id }) {
            return found
        }
        return dashboardBots.first
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            // Top bar
            HStack(spacing: 12) {
                Image(systemName: "slider.horizontal.3")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
                Text(l.t("Hermes 网关配置", "Hermes Gateway Configuration"))
                    .font(.system(size: 15, weight: .semibold))

                if !dashboardBots.isEmpty {
                    Picker(l.t("目标 Bot", "Target Bot"), selection: Binding(
                        get: { activeBot?.id ?? "" },
                        set: { selectedBotId = $0 }
                    )) {
                        ForEach(dashboardBots) { bot in
                            Text("\(bot.title) (\(bot.profileName))").tag(bot.id)
                        }
                    }
                    .labelsHidden()
                    .frame(maxWidth: 260)
                }

                Spacer()

                if let bot = activeBot, let acc = store.account(for: bot),
                   let webURL = HermesValidation.safeExternalHTTPURL(acc.baseURL) {
                    Button {
                        NSWorkspace.shared.open(webURL)
                    } label: {
                        Label(l.t("网页版", "Web UI"), systemImage: "safari")
                    }
                    .controlSize(.small)
                }

                Button { dismiss() } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            Divider()

            if let bot = activeBot, let acc = store.account(for: bot), let client = store.modelsClient {
                HSplitView {
                    List(selection: $selectedTab) {
                        Section(l.t("模型与供应商", "Models & Providers")) {
                            ForEach([GatewayConfigTab.models, .auxiliary, .fallback, .aliases, .credentials, .endpoints, .oauth, .quota]) { tab in
                                Label(tab.title(l: l), systemImage: tab.systemImage)
                                    .tag(tab)
                            }
                        }
                        Section(l.t("能力与工具", "Capabilities & Tools")) {
                            ForEach([GatewayConfigTab.skills, .toolsets, .runtime, .mcp]) { tab in
                                Label(tab.title(l: l), systemImage: tab.systemImage)
                                    .tag(tab)
                            }
                        }
                        Section(l.t("记忆与安全", "Memory & Security")) {
                            ForEach([GatewayConfigTab.memory, .approvals, .workspace]) { tab in
                                Label(tab.title(l: l), systemImage: tab.systemImage)
                                    .tag(tab)
                            }
                        }
                        Section(l.t("自动化与运维", "Automation & Ops")) {
                            ForEach([GatewayConfigTab.cron, .channels, .webhooksMoA, .operations]) { tab in
                                Label(tab.title(l: l), systemImage: tab.systemImage)
                                    .tag(tab)
                            }
                        }
                    }
                    .listStyle(.sidebar)
                    .frame(minWidth: 195, idealWidth: 215, maxWidth: 245)

                    Group {
                        switch selectedTab {
                        case .models:
                            ModelsAndReasoningPane(store: store, bot: bot, account: acc, client: client)
                        case .auxiliary:
                            AuxiliaryModelsPane(store: store, bot: bot, account: acc, client: client)
                        case .fallback:
                            FallbackChainPane(store: store, bot: bot, account: acc, client: client)
                        case .aliases:
                            ModelAliasesPane(store: store, bot: bot, account: acc, client: client)
                        case .credentials:
                            ProviderCredentialsPane(store: store, bot: bot, account: acc, client: client)
                        case .endpoints:
                            CustomEndpointsPane(store: store, bot: bot, account: acc, client: client)
                        case .oauth:
                            ProviderOAuthPane(store: store, bot: bot, account: acc, client: client)
                        case .quota:
                            QuotaOverviewPane(store: store, bot: bot, account: acc, client: client)
                        case .skills:
                            if let stClient = store.skillsToolsMCPClient {
                                SkillsAndHubPane(store: store, bot: bot, account: acc, client: stClient)
                            }
                        case .toolsets:
                            if let stClient = store.skillsToolsMCPClient {
                                ToolsetsAndTerminalPane(store: store, bot: bot, account: acc, client: stClient)
                            }
                        case .runtime:
                            if let stClient = store.skillsToolsMCPClient {
                                ProfileSettingsPane(
                                    store: store,
                                    bot: bot,
                                    account: acc,
                                    client: stClient,
                                    titleZh: "运行、委派、浏览器与语音设置",
                                    titleEn: "Runtime, Delegation, Browser & Voice",
                                    sectionIds: ["runtime", "terminal", "containers", "browser", "delegation", "voice", "chat"]
                                )
                            }
                        case .mcp:
                            if let stClient = store.skillsToolsMCPClient {
                                MCPServersPane(store: store, bot: bot, account: acc, client: stClient)
                            }
                        case .memory:
                            if let mwClient = store.memoryWorkspaceClient, let stClient = store.skillsToolsMCPClient {
                                MemoryAndPersonaPane(store: store, bot: bot, account: acc, client: mwClient, profileClient: stClient)
                            }
                        case .approvals:
                            if let mwClient = store.memoryWorkspaceClient, let stClient = store.skillsToolsMCPClient {
                                ApprovalsAndCheckpointsPane(store: store, bot: bot, account: acc, client: mwClient, profileClient: stClient)
                            }
                        case .workspace:
                            if let mwClient = store.memoryWorkspaceClient {
                                WorkspaceFilesBrowserPane(store: store, bot: bot, account: acc, client: mwClient)
                            }
                        case .cron:
                            if let opsClient = store.cronChannelsOpsClient {
                                CronAndBlueprintsPane(store: store, bot: bot, account: acc, client: opsClient)
                            }
                        case .channels:
                            if let opsClient = store.cronChannelsOpsClient {
                                ChannelsAndPairingsPane(store: store, bot: bot, account: acc, client: opsClient)
                            }
                        case .webhooksMoA:
                            if let opsClient = store.cronChannelsOpsClient {
                                WebhooksAndMoAPane(store: store, bot: bot, account: acc, client: opsClient)
                            }
                        case .operations:
                            if let opsClient = store.cronChannelsOpsClient, let stClient = store.skillsToolsMCPClient {
                                OperationsAndLogsPane(store: store, bot: bot, account: acc, client: opsClient, actionClient: stClient)
                            }
                        }
                    }
                    .id("\(bot.id)::\(selectedTab.rawValue)")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "server.rack")
                        .font(.system(size: 32))
                        .foregroundStyle(.tertiary)
                    Text(l.t("请先接入 Hermes Dashboard 网关后再管理网关配置。", "Connect a Hermes Dashboard gateway first to manage gateway settings."))
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(minWidth: 880, idealWidth: 980, minHeight: 580, idealHeight: 680)
    }
}

// MARK: - 6A.1 Models & Reasoning Effort Pane

private struct ModelsAndReasoningPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardModelsGatewayProtocol

    @State private var catalog: ModelCatalog?
    @State private var selectedProvider: String = ""
    @State private var selectedModel: String = ""
    @State private var selectedEffort: ReasoningEffort = .medium
    @State private var searchQuery: String = ""
    @State private var loading = false
    @State private var saving = false
    @State private var statusMessage: String?
    @State private var errorMessage: String?
    @State private var pendingExpensiveWarning: String?

    private var filteredOptions: [ModelOption] {
        let all = catalog?.options ?? []
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return all }
        return all.filter {
            $0.model.lowercased().contains(q)
                || $0.provider.lowercased().contains(q)
                || $0.providerName.lowercased().contains(q)
        }
    }

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(l.t("默认模型与推理强度", "Default Model & Reasoning Effort"))
                        .font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button {
                        Task { await load(force: true) }
                    } label: {
                        Label(l.t("刷新目录", "Refresh"), systemImage: "arrow.clockwise")
                    }
                    .controlSize(.small)
                    .disabled(loading)
                }

                if let errorMessage {
                    Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.red)
                }
                if let statusMessage {
                    Label(statusMessage, systemImage: "checkmark.circle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.green)
                }

                GroupBox(l.t("当前 Profile 默认路由", "Profile Default Route")) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            TextField(l.t("供应商 ID", "Provider"), text: $selectedProvider)
                                .textFieldStyle(.roundedBorder)
                                .frame(width: 180)
                            TextField(l.t("模型 ID", "Model ID"), text: $selectedModel)
                                .textFieldStyle(.roundedBorder)
                            Button(l.t("保存默认模型", "Save Default")) {
                                Task { await saveMainModel(confirmed: false) }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(saving || selectedProvider.isEmpty || selectedModel.isEmpty)
                        }

                        HStack {
                            Text(l.t("默认推理强度", "Default Reasoning"))
                                .font(.system(size: 12.5))
                                .foregroundStyle(.secondary)
                            Picker("", selection: $selectedEffort) {
                                ForEach(ReasoningEffort.allCases) { effort in
                                    Text(effort.displayName).tag(effort)
                                }
                            }
                            .pickerStyle(.segmented)
                            Button(l.t("应用", "Apply")) {
                                Task { await saveReasoning() }
                            }
                            .controlSize(.small)
                            .disabled(saving)
                        }
                    }
                    .padding(6)
                }

                GroupBox(l.t("可用模型目录 (\(filteredOptions.count))", "Available Models (\(filteredOptions.count))")) {
                    VStack(alignment: .leading, spacing: 8) {
                        TextField(l.t("按模型或供应商筛选…", "Filter by model or provider…"), text: $searchQuery)
                            .textFieldStyle(.roundedBorder)

                        if loading && catalog == nil {
                            ProgressView().padding()
                        } else if filteredOptions.isEmpty {
                            Text(l.t("暂无已认证的可用模型，请先在「供应商凭据与池」配置 API Key 或 OAuth。", "No authenticated models yet. Configure provider credentials or OAuth first."))
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .padding(.vertical, 8)
                        } else {
                            LazyVStack(alignment: .leading, spacing: 4) {
                                ForEach(filteredOptions.prefix(120)) { opt in
                                    let isCurrent = opt.model == selectedModel && opt.provider == selectedProvider
                                    HStack {
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(opt.model)
                                                .font(.system(size: 12.5, weight: isCurrent ? .semibold : .regular, design: .monospaced))
                                            Text("\(opt.providerName) (\(opt.provider))")
                                                .font(.system(size: 11))
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        if isCurrent {
                                            Image(systemName: "checkmark.circle.fill")
                                                .foregroundStyle(Color.accentColor)
                                        } else {
                                            Button(l.t("选用", "Select")) {
                                                selectedProvider = opt.provider
                                                selectedModel = opt.model
                                            }
                                            .controlSize(.mini)
                                        }
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(isCurrent ? Color.accentColor.opacity(0.08) : Color.clear)
                                    .clipShape(RoundedRectangle(cornerRadius: 6))
                                }
                            }
                        }
                    }
                    .padding(6)
                }
            }
            .padding(16)
        }
        .task { await load(force: false) }
        .alert(
            l.t("高费用模型确认", "Confirm Model Change"),
            isPresented: Binding(get: { pendingExpensiveWarning != nil }, set: { if !$0 { pendingExpensiveWarning = nil } })
        ) {
            Button(l.t("取消", "Cancel"), role: .cancel) { pendingExpensiveWarning = nil }
            Button(l.t("确认保存", "Confirm")) {
                pendingExpensiveWarning = nil
                Task { await saveMainModel(confirmed: true) }
            }
        } message: {
            Text(pendingExpensiveWarning ?? "")
        }
    }

    private func load(force: Bool) async {
        loading = true
        errorMessage = nil
        do {
            let loaded = try await store.loadModelCatalog(for: bot, forceRefresh: force)
            catalog = loaded
            if selectedModel.isEmpty { selectedModel = loaded.profileModel ?? bot.model ?? "" }
            if selectedProvider.isEmpty { selectedProvider = loaded.profileProvider ?? bot.provider ?? "" }
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func saveMainModel(confirmed: Bool) async {
        saving = true
        errorMessage = nil
        statusMessage = nil
        let version = store.currentLoginVersion(for: account.id)
        let previous = catalog
        let fence = store.gatewaySettingsCache.beginWrite(
            accountId: account.id,
            section: .models,
            loginVersion: version,
            optimisticValue: ModelCatalog(
                profileModel: selectedModel,
                profileProvider: selectedProvider,
                options: catalog?.options ?? []
            )
        )
        do {
            let res = try await client.setProfileModel(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                slot: "main",
                task: nil,
                provider: selectedProvider,
                model: selectedModel,
                reasoningEffort: nil,
                clearReasoningEffort: false,
                confirmed: confirmed,
                proxy: account.proxy
            )
            if !res.applied {
                _ = store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence)
                pendingExpensiveWarning = res.warning
            } else {
                let updated = ModelCatalog(
                    profileModel: res.model ?? selectedModel,
                    profileProvider: res.provider ?? selectedProvider,
                    options: catalog?.options ?? []
                )
                _ = store.gatewaySettingsCache.completeWrite(updated, fence: fence)
                catalog = updated
                statusMessage = store.l10n.t("已保存默认模型", "Default model saved")
            }
        } catch {
            _ = store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence)
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func saveReasoning() async {
        saving = true
        errorMessage = nil
        statusMessage = nil
        do {
            try await client.setProfileReasoningEffort(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                effort: selectedEffort,
                proxy: account.proxy
            )
            statusMessage = store.l10n.t("已保存默认推理强度", "Default reasoning effort saved")
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}

// MARK: - 6A.2 Auxiliary Models Pane

private struct AuxiliaryModelsPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardModelsGatewayProtocol

    @State private var tasks: [AuxiliaryModelEntry] = []
    @State private var loading = false
    @State private var savingTask: String?
    @State private var notice: String?
    @State private var errorMessage: String?

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text(l.t("辅助模型路由（始终实时拉取）", "Auxiliary Models (Always Fresh)"))
                        .font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button {
                        Task { await load() }
                    } label: {
                        Label(l.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                    }
                    .controlSize(.small)
                }

                if let errorMessage {
                    Text(errorMessage).font(.system(size: 12)).foregroundStyle(.red)
                }
                if let notice {
                    Text(notice).font(.system(size: 12)).foregroundStyle(.green)
                }

                if loading && tasks.isEmpty {
                    ProgressView().padding()
                } else if tasks.isEmpty {
                    Text(l.t("当前网关未返回辅助模型任务。", "No auxiliary model tasks returned by gateway."))
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                } else {
                    ForEach($tasks) { $item in
                        GroupBox {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack {
                                    Text(item.label ?? item.task)
                                        .font(.system(size: 13, weight: .semibold))
                                    Text(item.task)
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                    Spacer()
                                    Button(l.t("保存", "Save")) {
                                        Task { await save(item) }
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)
                                    .disabled(savingTask == item.task)
                                }
                                if let hint = item.hint, !hint.isEmpty {
                                    Text(hint).font(.system(size: 11.5)).foregroundStyle(.secondary)
                                }
                                HStack(spacing: 8) {
                                    TextField("provider", text: $item.provider)
                                        .textFieldStyle(.roundedBorder)
                                        .frame(width: 140)
                                    TextField("model", text: $item.model)
                                        .textFieldStyle(.roundedBorder)
                                    TextField(
                                        l.t("推理强度（可留空）", "effort (optional)"),
                                        text: Binding(
                                            get: { item.reasoningEffort ?? "" },
                                            set: { item.reasoningEffort = $0.isEmpty ? nil : $0 }
                                        )
                                    )
                                    .textFieldStyle(.roundedBorder)
                                    .frame(width: 120)
                                }
                            }
                            .padding(4)
                        }
                    }
                }
            }
            .padding(16)
        }
        .task { await load() }
    }

    private func load() async {
        loading = true
        errorMessage = nil
        let version = store.currentLoginVersion(for: account.id)
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .auxiliaryModels, loginVersion: version)
        do {
            let loaded = try await client.listAuxiliaryModels(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                proxy: account.proxy
            )
            if store.gatewaySettingsCache.commitRead(loaded, fence: fence) {
                tasks = loaded
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func save(_ item: AuxiliaryModelEntry) async {
        savingTask = item.task
        errorMessage = nil
        notice = nil
        let version = store.currentLoginVersion(for: account.id)
        let fence = store.gatewaySettingsCache.beginWrite(
            accountId: account.id,
            section: .auxiliaryModels,
            loginVersion: version,
            optimisticValue: tasks
        )
        do {
            let res = try await client.setProfileModel(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                slot: "auxiliary",
                task: item.task,
                provider: item.provider,
                model: item.model,
                reasoningEffort: item.reasoningEffort,
                clearReasoningEffort: item.reasoningEffort == nil,
                confirmed: true,
                proxy: account.proxy
            )
            if res.applied {
                _ = store.gatewaySettingsCache.completeWrite(tasks, fence: fence)
                notice = store.l10n.t("已保存辅助任务 \(item.task)", "Saved auxiliary task \(item.task)")
            } else {
                _ = store.gatewaySettingsCache.rollbackWrite(to: Optional<[AuxiliaryModelEntry]>.none, fence: fence)
                errorMessage = res.warning ?? store.l10n.t("未确认保存", "Save not confirmed")
            }
        } catch {
            _ = store.gatewaySettingsCache.rollbackWrite(to: Optional<[AuxiliaryModelEntry]>.none, fence: fence)
            errorMessage = error.localizedDescription
        }
        savingTask = nil
    }
}

// MARK: - 6A.3 Fallback Chain Pane

private struct FallbackChainPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardModelsGatewayProtocol

    @State private var entries: [FallbackProviderEntry] = []
    @State private var newProvider = ""
    @State private var newModel = ""
    @State private var loading = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("回退模型链（主模型不可用时按序降级）", "Fallback Model Chain"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button(l.t("刷新", "Refresh")) { Task { await load(force: true) } }
                    .controlSize(.small)
                Button(l.t("保存回退链", "Save Chain")) { Task { await save() } }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(saving)
            }

            if let errorMessage { Text(errorMessage).font(.system(size: 12)).foregroundStyle(.red) }
            if let statusMessage { Text(statusMessage).font(.system(size: 12)).foregroundStyle(.green) }

            HStack {
                TextField(l.t("供应商 ID（如 openrouter）", "Provider ID"), text: $newProvider)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 180)
                TextField(l.t("模型 ID", "Model ID"), text: $newModel)
                    .textFieldStyle(.roundedBorder)
                Button(l.t("追加", "Add")) {
                    let p = newProvider.trimmingCharacters(in: .whitespacesAndNewlines)
                    let m = newModel.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !p.isEmpty, !m.isEmpty else { return }
                    entries.append(FallbackProviderEntry(provider: p, model: m))
                    newProvider = ""
                    newModel = ""
                }
                .disabled(newProvider.trimmingCharacters(in: .whitespaces).isEmpty || newModel.trimmingCharacters(in: .whitespaces).isEmpty)
            }

            List {
                ForEach(Array(entries.enumerated()), id: \.offset) { idx, entry in
                    HStack {
                        Text("#\(idx + 1)")
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(.secondary)
                        Text("\(entry.provider) / \(entry.model)")
                            .font(.system(size: 12.5, design: .monospaced))
                        Spacer()
                        Button {
                            guard idx > 0 else { return }
                            entries.swapAt(idx, idx - 1)
                        } label: { Image(systemName: "arrow.up") }
                        .buttonStyle(.borderless)
                        .disabled(idx == 0)
                        Button {
                            guard idx + 1 < entries.count else { return }
                            entries.swapAt(idx, idx + 1)
                        } label: { Image(systemName: "arrow.down") }
                        .buttonStyle(.borderless)
                        .disabled(idx + 1 >= entries.count)
                        Button(role: .destructive) {
                            entries.remove(at: idx)
                        } label: { Image(systemName: "trash") }
                        .buttonStyle(.borderless)
                    }
                }
            }
            .listStyle(.bordered)
        }
        .padding(16)
        .task { await load(force: false) }
    }

    private func load(force: Bool) async {
        let version = store.currentLoginVersion(for: account.id)
        if !force,
           let cached: (value: [FallbackProviderEntry], needsRevalidate: Bool) = store.gatewaySettingsCache.read(
               accountId: account.id, section: .fallbackProviders, loginVersion: version
           ) {
            entries = cached.value
            if !cached.needsRevalidate { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .fallbackProviders, loginVersion: version)
        do {
            let loaded = try await client.getFallbackProviders(
                accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy
            )
            if store.gatewaySettingsCache.commitRead(loaded, fence: fence) {
                entries = loaded
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func save() async {
        saving = true
        errorMessage = nil
        statusMessage = nil
        let version = store.currentLoginVersion(for: account.id)
        let previous: [FallbackProviderEntry]? = store.gatewaySettingsCache.read(
            accountId: account.id, section: .fallbackProviders, loginVersion: version
        )?.value
        let fence = store.gatewaySettingsCache.beginWrite(
            accountId: account.id, section: .fallbackProviders, loginVersion: version, optimisticValue: entries
        )
        do {
            let confirmed = try await client.saveFallbackProviders(
                accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, entries: entries, proxy: account.proxy
            )
            _ = store.gatewaySettingsCache.completeWrite(confirmed, fence: fence)
            entries = confirmed
            statusMessage = store.l10n.t("回退链已保存并校验", "Fallback chain saved and verified")
        } catch {
            _ = store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence)
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}

// MARK: - 6A.4 Model Aliases Pane

private struct ModelAliasesPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardModelsGatewayProtocol

    @State private var aliases: [ModelAliasItem] = []
    @State private var aliasName = ""
    @State private var editingPreviousAlias: String?
    @State private var editingSource: ModelAliasSource?
    @State private var modelId = ""
    @State private var providerId = ""
    @State private var baseUrl = ""
    @State private var apiKey = ""
    @State private var keyEnv = ""
    @State private var clearApiKey = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?
    @State private var saving = false

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("模型别名（更新/删除保留原 YAML 注释）", "Model Aliases (Preserves YAML Comments)"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button(l.t("刷新", "Refresh")) { Task { await load(force: true) } }.controlSize(.small)
            }
            if let errorMessage { Text(errorMessage).font(.system(size: 12)).foregroundStyle(.red) }
            if let statusMessage { Text(statusMessage).font(.system(size: 12)).foregroundStyle(.green) }

            GroupBox(editingPreviousAlias == nil ? l.t("新增别名", "Add Alias") : l.t("编辑别名 \(editingPreviousAlias!)", "Edit Alias \(editingPreviousAlias!)")) {
                VStack(spacing: 8) {
                    HStack {
                        TextField(l.t("别名（如 fast）", "Alias"), text: $aliasName).textFieldStyle(.roundedBorder)
                        TextField(l.t("模型 ID", "Model ID"), text: $modelId).textFieldStyle(.roundedBorder)
                        TextField(l.t("供应商（可选）", "Provider (opt)"), text: $providerId).textFieldStyle(.roundedBorder)
                    }
                    HStack {
                        TextField(l.t("Base URL（可选）", "Base URL (opt)"), text: $baseUrl).textFieldStyle(.roundedBorder)
                        SecureField(l.t("API Key（留空保持原值）", "API Key (leave blank to keep)"), text: $apiKey).textFieldStyle(.roundedBorder)
                        TextField(l.t("Key Env（可选）", "Key Env (opt)"), text: $keyEnv).textFieldStyle(.roundedBorder).frame(width: 140)
                    }
                    HStack {
                        if editingPreviousAlias != nil {
                            Toggle(l.t("清除已保存的 API Key", "Clear saved API Key"), isOn: $clearApiKey)
                                .controlSize(.small)
                        }
                        Spacer()
                        if editingPreviousAlias != nil {
                            Button(l.t("取消编辑", "Cancel")) { resetForm() }.controlSize(.small)
                        }
                        Button(editingPreviousAlias == nil ? l.t("新增别名", "Add Alias") : l.t("更新别名", "Update Alias")) {
                            Task { await save() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(saving || aliasName.isEmpty || modelId.isEmpty)
                    }
                }
                .padding(6)
            }

            List {
                ForEach(aliases) { item in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(item.alias).font(.system(size: 13, weight: .semibold, design: .monospaced))
                                Text("→ \(item.model)").font(.system(size: 12, design: .monospaced))
                                if let provider = item.provider {
                                    Text("[\(provider)]").font(.system(size: 11)).foregroundStyle(.secondary)
                                }
                                if item.hasApiKey {
                                    Text("KEY").font(.system(size: 10, weight: .semibold)).padding(.horizontal, 5).padding(.vertical, 1).background(Color.green.opacity(0.15)).clipShape(Capsule())
                                }
                            }
                            if let url = item.baseUrl {
                                Text(url).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Button(l.t("编辑", "Edit")) {
                            aliasName = item.alias
                            editingPreviousAlias = item.alias
                            editingSource = item.source
                            modelId = item.model
                            providerId = item.provider ?? ""
                            baseUrl = item.baseUrl ?? ""
                            keyEnv = item.keyEnv ?? ""
                            apiKey = ""
                            clearApiKey = false
                        }
                        .controlSize(.small)
                        Button(l.t("删除", "Delete"), role: .destructive) {
                            Task { await delete(item) }
                        }
                        .controlSize(.small)
                    }
                }
            }
            .listStyle(.bordered)
        }
        .padding(16)
        .task { await load(force: false) }
    }

    private func resetForm() {
        aliasName = ""
        editingPreviousAlias = nil
        editingSource = nil
        modelId = ""
        providerId = ""
        baseUrl = ""
        apiKey = ""
        keyEnv = ""
        clearApiKey = false
    }

    private func load(force: Bool) async {
        let version = store.currentLoginVersion(for: account.id)
        if !force,
           let cached: (value: [ModelAliasItem], needsRevalidate: Bool) = store.gatewaySettingsCache.read(
               accountId: account.id, section: .modelAliases, loginVersion: version
           ) {
            aliases = cached.value
            if !cached.needsRevalidate { return }
        }
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .modelAliases, loginVersion: version)
        do {
            let loaded = try await client.listModelAliases(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(loaded, fence: fence) {
                aliases = loaded
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func save() async {
        saving = true
        errorMessage = nil
        statusMessage = nil
        let isUpdate = editingPreviousAlias != nil
        let draft = ModelAliasDraft(
            alias: aliasName,
            previousAlias: editingPreviousAlias,
            source: editingSource,
            model: modelId,
            provider: providerId.isEmpty ? nil : providerId,
            baseUrl: baseUrl.isEmpty ? nil : baseUrl,
            apiKey: apiKey.isEmpty ? nil : apiKey,
            keyEnv: keyEnv.isEmpty ? nil : keyEnv,
            clearApiKey: clearApiKey
        )
        let version = store.currentLoginVersion(for: account.id)
        let fence = store.gatewaySettingsCache.beginWrite(accountId: account.id, section: .modelAliases, loginVersion: version, optimisticValue: aliases)
        do {
            let next = try await client.saveModelAlias(
                accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, draft: draft, isUpdate: isUpdate, proxy: account.proxy
            )
            _ = store.gatewaySettingsCache.completeWrite(next, fence: fence)
            aliases = next
            statusMessage = store.l10n.t("模型别名已保存", "Model alias saved")
            resetForm()
        } catch {
            _ = store.gatewaySettingsCache.rollbackWrite(to: aliases, fence: fence)
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func delete(_ item: ModelAliasItem) async {
        saving = true
        errorMessage = nil
        let version = store.currentLoginVersion(for: account.id)
        let previous = aliases
        let fence = store.gatewaySettingsCache.beginWrite(accountId: account.id, section: .modelAliases, loginVersion: version, optimisticValue: aliases.filter { $0.id != item.id })
        do {
            let next = try await client.deleteModelAlias(
                accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, alias: item.alias, source: item.source, proxy: account.proxy
            )
            _ = store.gatewaySettingsCache.completeWrite(next, fence: fence)
            aliases = next
        } catch {
            _ = store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence)
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}

// MARK: - 6A.5 Provider Env Credentials & Pools Pane

private struct ProviderCredentialsPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardModelsGatewayProtocol

    @State private var envItems: [ProviderEnvKeyItem] = []
    @State private var pools: [CredentialPool] = []
    @State private var envKey = ""
    @State private var envValue = ""
    @State private var poolProvider = ""
    @State private var poolApiKey = ""
    @State private var poolLabel = ""
    @State private var validationMessage: String?
    @State private var errorMessage: String?
    @State private var busy = false

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(l.t("供应商凭据（仅展示脱敏状态）与多账号凭据池", "Provider Credentials & Pools"))
                        .font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button(l.t("刷新", "Refresh")) { Task { await load(force: true) } }.controlSize(.small)
                }

                if let errorMessage { Text(errorMessage).font(.system(size: 12)).foregroundStyle(.red) }
                if let validationMessage { Text(validationMessage).font(.system(size: 12)).foregroundStyle(.blue) }

                GroupBox(l.t("写入 / 校验环境变量凭据", "Set / Validate Provider Env")) {
                    HStack {
                        TextField("OPENAI_API_KEY", text: $envKey).textFieldStyle(.roundedBorder).frame(width: 200)
                        SecureField(l.t("输入密钥或地址（不会本地明文落盘）", "Secret or base URL"), text: $envValue).textFieldStyle(.roundedBorder)
                        Button(l.t("校验", "Validate")) { Task { await validateEnv() } }
                            .disabled(busy || envKey.isEmpty || envValue.isEmpty)
                        Button(l.t("保存", "Save")) { Task { await saveEnv() } }
                            .buttonStyle(.borderedProminent)
                            .disabled(busy || envKey.isEmpty || envValue.isEmpty)
                    }
                    .padding(6)
                }

                GroupBox(l.t("已声明环境变量 (\(envItems.count))", "Configured Environment Keys (\(envItems.count))")) {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(envItems) { item in
                            HStack {
                                Image(systemName: item.configured ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(item.configured ? .green : .secondary)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(item.key).font(.system(size: 12, weight: .medium, design: .monospaced))
                                    if let label = item.providerLabel ?? item.label {
                                        Text(label).font(.system(size: 11)).foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                if let masked = item.redactedValue {
                                    Text(masked).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                                }
                                Button(l.t("填名", "Pick")) { envKey = item.key }.controlSize(.mini)
                                if item.configured {
                                    Button(l.t("清除", "Delete"), role: .destructive) { Task { await deleteEnv(item.key) } }.controlSize(.mini)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                    .padding(6)
                }

                GroupBox(l.t("多账号凭据池 (\(pools.count))", "Credential Pools (\(pools.count))")) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            TextField(l.t("供应商（如 anthropic）", "Provider"), text: $poolProvider).textFieldStyle(.roundedBorder).frame(width: 150)
                            SecureField("API Key", text: $poolApiKey).textFieldStyle(.roundedBorder)
                            TextField(l.t("备注（可选）", "Label"), text: $poolLabel).textFieldStyle(.roundedBorder).frame(width: 120)
                            Button(l.t("添加槽位", "Add Slot")) { Task { await addPool() } }
                                .buttonStyle(.borderedProminent)
                                .disabled(busy || poolProvider.isEmpty || poolApiKey.isEmpty)
                        }
                        ForEach(pools) { pool in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(pool.provider).font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                                ForEach(pool.entries) { entry in
                                    HStack {
                                        Text("#\(entry.index) \(entry.label.isEmpty ? entry.id : entry.label)")
                                            .font(.system(size: 12))
                                        if let count = entry.requestCount {
                                            Text("(\(count) reqs)").font(.system(size: 11)).foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        Button(role: .destructive) {
                                            Task { await deletePool(provider: pool.provider, index: entry.index) }
                                        } label: { Image(systemName: "trash") }
                                        .buttonStyle(.borderless)
                                    }
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    }
                    .padding(6)
                }
            }
            .padding(16)
        }
        .task { await load(force: false) }
    }

    private func load(force: Bool) async {
        let version = store.currentLoginVersion(for: account.id)
        if !force,
           let cachedEnv: (value: [ProviderEnvKeyItem], needsRevalidate: Bool) = store.gatewaySettingsCache.read(accountId: account.id, section: .providerEnv, loginVersion: version),
           let cachedPools: (value: [CredentialPool], needsRevalidate: Bool) = store.gatewaySettingsCache.read(accountId: account.id, section: .credentialPools, loginVersion: version) {
            envItems = cachedEnv.value
            pools = cachedPools.value
            if !cachedEnv.needsRevalidate && !cachedPools.needsRevalidate { return }
        }
        let envFence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .providerEnv, loginVersion: version)
        let poolFence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .credentialPools, loginVersion: version)
        do {
            let loadedEnv = try await client.listProviderEnv(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(loadedEnv, fence: envFence) { envItems = loadedEnv }
        } catch {
            errorMessage = error.localizedDescription
        }
        if let loadedPools = try? await client.listCredentialPools(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy) {
            if store.gatewaySettingsCache.commitRead(loadedPools, fence: poolFence) { pools = loadedPools }
        }
    }

    private func validateEnv() async {
        busy = true
        errorMessage = nil
        validationMessage = nil
        do {
            let res = try await client.validateProviderCredential(
                accountId: account.id, baseURL: account.baseURL, profile: bot.profileName,
                key: envKey, value: envValue, apiKey: nil, proxy: account.proxy
            )
            validationMessage = "\(res.ok ? "✓" : "✗") \(res.message)" + (res.models.isEmpty ? "" : " (\(res.models.count) models)")
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }

    private func saveEnv() async {
        busy = true
        errorMessage = nil
        do {
            try await client.setProviderEnv(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, key: envKey, value: envValue, proxy: account.proxy)
            envValue = ""
            store.gatewaySettingsCache.invalidate(accountId: account.id, section: .models)
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }

    private func deleteEnv(_ key: String) async {
        busy = true
        errorMessage = nil
        do {
            try await client.deleteProviderEnv(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, key: key, proxy: account.proxy)
            store.gatewaySettingsCache.invalidate(accountId: account.id, section: .models)
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }

    private func addPool() async {
        busy = true
        errorMessage = nil
        do {
            try await client.addPoolCredential(
                accountId: account.id, baseURL: account.baseURL, profile: bot.profileName,
                provider: poolProvider, apiKey: poolApiKey, label: poolLabel.isEmpty ? nil : poolLabel, proxy: account.proxy
            )
            poolApiKey = ""
            poolLabel = ""
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }

    private func deletePool(provider: String, index: Int) async {
        busy = true
        errorMessage = nil
        do {
            try await client.deletePoolCredential(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, provider: provider, index: index, proxy: account.proxy)
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }
}

// MARK: - 6A.6 Custom Endpoints Pane

private struct CustomEndpointsPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardModelsGatewayProtocol

    @State private var endpoints: [CustomEndpointItem] = []
    @State private var name = ""
    @State private var baseUrl = ""
    @State private var model = ""
    @State private var apiKey = ""
    @State private var makeDefault = false
    @State private var validateResult: CustomEndpointValidateResult?
    @State private var errorMessage: String?
    @State private var busy = false

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("自定义兼容端点", "Custom OpenAI/Anthropic-Compatible Endpoints"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button(l.t("刷新", "Refresh")) { Task { await load(force: true) } }.controlSize(.small)
            }
            if let errorMessage { Text(errorMessage).font(.system(size: 12)).foregroundStyle(.red) }
            if let v = validateResult {
                Label(
                    "\(v.ok ? "连通正常" : "校验未通过")：\(v.message) · \(v.models.count) models",
                    systemImage: v.ok ? "checkmark.seal.fill" : "xmark.octagon.fill"
                )
                .font(.system(size: 12))
                .foregroundStyle(v.ok ? .green : .orange)
            }

            GroupBox(l.t("新增并校验自定义端点", "Add & Validate Custom Endpoint")) {
                VStack(spacing: 8) {
                    HStack {
                        TextField(l.t("名称", "Name"), text: $name).textFieldStyle(.roundedBorder).frame(width: 140)
                        TextField("https://api.example.com/v1", text: $baseUrl).textFieldStyle(.roundedBorder)
                    }
                    HStack {
                        TextField(l.t("默认模型 ID", "Model ID"), text: $model).textFieldStyle(.roundedBorder)
                        SecureField("API Key", text: $apiKey).textFieldStyle(.roundedBorder)
                        Toggle(l.t("设为默认", "Default"), isOn: $makeDefault).controlSize(.small)
                    }
                    HStack {
                        Spacer()
                        Button(l.t("测试连通", "Validate")) { Task { await validate() } }
                            .disabled(busy || baseUrl.isEmpty)
                        Button(l.t("保存端点", "Save Endpoint")) { Task { await save() } }
                            .buttonStyle(.borderedProminent)
                            .disabled(busy || name.isEmpty || baseUrl.isEmpty || model.isEmpty)
                    }
                }
                .padding(6)
            }

            List {
                ForEach(endpoints) { ep in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(ep.name).font(.system(size: 13, weight: .semibold))
                                if ep.active {
                                    Text(l.t("当前激活", "Active"))
                                        .font(.system(size: 10, weight: .semibold))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 1)
                                        .background(Color.accentColor.opacity(0.15))
                                        .clipShape(Capsule())
                                }
                            }
                            Text("\(ep.baseUrl) · \(ep.model)")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if !ep.active {
                            Button(l.t("激活", "Activate")) { Task { await activate(ep.id) } }.controlSize(.small)
                        }
                        Button(l.t("删除", "Delete"), role: .destructive) { Task { await delete(ep.id) } }.controlSize(.small)
                    }
                }
            }
            .listStyle(.bordered)
        }
        .padding(16)
        .task { await load(force: false) }
    }

    private func load(force: Bool) async {
        let version = store.currentLoginVersion(for: account.id)
        if !force,
           let cached: (value: [CustomEndpointItem], needsRevalidate: Bool) = store.gatewaySettingsCache.read(accountId: account.id, section: .customEndpoints, loginVersion: version) {
            endpoints = cached.value
            if !cached.needsRevalidate { return }
        }
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .customEndpoints, loginVersion: version)
        do {
            let loaded = try await client.listCustomEndpoints(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(loaded, fence: fence) { endpoints = loaded }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func validate() async {
        busy = true
        errorMessage = nil
        do {
            let draft = CustomEndpointDraft(name: name, baseUrl: baseUrl, model: model, apiKey: apiKey.isEmpty ? nil : apiKey)
            validateResult = try await client.validateCustomEndpoint(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, draft: draft, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }

    private func save() async {
        busy = true
        errorMessage = nil
        do {
            let draft = CustomEndpointDraft(name: name, baseUrl: baseUrl, model: model, apiKey: apiKey.isEmpty ? nil : apiKey, makeDefault: makeDefault)
            try await client.saveCustomEndpoint(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, draft: draft, proxy: account.proxy)
            name = ""; baseUrl = ""; model = ""; apiKey = ""; makeDefault = false
            store.gatewaySettingsCache.invalidate(accountId: account.id, section: .models)
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }

    private func activate(_ id: String) async {
        busy = true
        errorMessage = nil
        do {
            try await client.activateCustomEndpoint(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, endpointId: id, proxy: account.proxy)
            store.gatewaySettingsCache.invalidate(accountId: account.id, section: .models)
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }

    private func delete(_ id: String) async {
        busy = true
        errorMessage = nil
        do {
            try await client.deleteCustomEndpoint(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, endpointId: id, proxy: account.proxy)
            store.gatewaySettingsCache.invalidate(accountId: account.id, section: .models)
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        busy = false
    }
}

// MARK: - 6A.7 Provider OAuth Pane

private struct ProviderOAuthPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardModelsGatewayProtocol

    @State private var items: [ProviderOAuthItem] = []
    @State private var activeSession: (providerId: String, start: ProviderOAuthStartResult)?
    @State private var manualCode = ""
    @State private var pollStatus: String?
    @State private var errorMessage: String?

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("供应商 OAuth 登录与解绑", "Provider OAuth Login & Unbind"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button(l.t("刷新", "Refresh")) { Task { await load(force: true) } }.controlSize(.small)
            }
            if let errorMessage { Text(errorMessage).font(.system(size: 12)).foregroundStyle(.red) }
            if let pollStatus { Text(pollStatus).font(.system(size: 12)).foregroundStyle(.blue) }

            if let session = activeSession {
                GroupBox(l.t("OAuth 授权进行中（\(session.providerId)）", "OAuth In Progress (\(session.providerId))")) {
                    VStack(alignment: .leading, spacing: 8) {
                        if let code = session.start.userCode {
                            HStack {
                                Text(l.t("设备验证码：", "Device Code:")).font(.system(size: 12))
                                Text(code).font(.system(size: 14, weight: .bold, design: .monospaced)).textSelection(.enabled)
                            }
                        }
                        HStack {
                            if let urlStr = session.start.authUrl ?? session.start.verificationUrl,
                               let url = HermesValidation.safeExternalHTTPURL(urlStr) {
                                Button(l.t("在浏览器打开授权页", "Open Auth Page")) {
                                    NSWorkspace.shared.open(url)
                                }
                                .buttonStyle(.borderedProminent)
                            }
                            Button(l.t("检查状态", "Check Status")) { Task { await pollOnce() } }
                            Button(l.t("取消", "Cancel"), role: .cancel) { Task { await cancelActive() } }
                        }
                        if session.start.flow == "pkce" {
                            HStack {
                                TextField(l.t("粘贴回调链接或授权码…", "Paste callback URL or code…"), text: $manualCode)
                                    .textFieldStyle(.roundedBorder)
                                Button(l.t("提交", "Submit")) { Task { await submitManual() } }
                                    .disabled(manualCode.trimmingCharacters(in: .whitespaces).isEmpty)
                            }
                        }
                    }
                    .padding(6)
                }
            }

            List {
                ForEach(items) { item in
                    HStack {
                        Image(systemName: item.status.loggedIn ? "checkmark.shield.fill" : "shield")
                            .foregroundStyle(item.status.loggedIn ? .green : .secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.name).font(.system(size: 13, weight: .semibold))
                            Text(item.status.loggedIn
                                 ? (item.status.sourceLabel ?? item.status.tokenPreview ?? l.t("已授权", "Connected"))
                                 : (item.subtitle ?? l.t("未授权", "Not connected")))
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if item.status.loggedIn && item.disconnectable {
                            Button(l.t("解绑", "Disconnect"), role: .destructive) {
                                Task { await disconnect(item.id) }
                            }
                            .controlSize(.small)
                        } else if item.flow != "external" {
                            Button(l.t("登录授权", "Sign In")) {
                                Task { await startOAuth(item.id) }
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                    }
                }
            }
            .listStyle(.bordered)
        }
        .padding(16)
        .task { await load(force: false) }
    }

    private func load(force: Bool) async {
        let version = store.currentLoginVersion(for: account.id)
        if !force,
           let cached: (value: [ProviderOAuthItem], needsRevalidate: Bool) = store.gatewaySettingsCache.read(accountId: account.id, section: .providerOAuth, loginVersion: version) {
            items = cached.value
            if !cached.needsRevalidate { return }
        }
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .providerOAuth, loginVersion: version)
        do {
            let loaded = try await client.listProviderOAuth(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(loaded, fence: fence) { items = loaded }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func startOAuth(_ providerId: String) async {
        errorMessage = nil
        pollStatus = nil
        do {
            let res = try await client.startProviderOAuth(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, providerId: providerId, proxy: account.proxy)
            activeSession = (providerId, res)
            if let urlStr = res.authUrl ?? res.verificationUrl, let url = HermesValidation.safeExternalHTTPURL(urlStr) {
                NSWorkspace.shared.open(url)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func pollOnce() async {
        guard let session = activeSession else { return }
        do {
            let res = try await client.pollProviderOAuth(
                accountId: account.id, baseURL: account.baseURL, profile: bot.profileName,
                providerId: session.providerId, sessionId: session.start.sessionId, waitSeconds: 0, proxy: account.proxy
            )
            pollStatus = store.l10n.t("状态：\(res.status)", "Status: \(res.status)") + (res.accountEmail.map { " (\($0))" } ?? "")
            if res.status == "approved" {
                activeSession = nil
                store.gatewaySettingsCache.invalidate(accountId: account.id, section: .models)
                await load(force: true)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func submitManual() async {
        guard let session = activeSession else { return }
        do {
            let res = try await client.submitProviderOAuth(
                accountId: account.id, baseURL: account.baseURL, profile: bot.profileName,
                providerId: session.providerId, sessionId: session.start.sessionId, code: manualCode, proxy: account.proxy
            )
            manualCode = ""
            pollStatus = res.message ?? res.status
            if res.ok {
                activeSession = nil
                store.gatewaySettingsCache.invalidate(accountId: account.id, section: .models)
                await load(force: true)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func cancelActive() async {
        if let session = activeSession {
            try? await client.cancelProviderOAuth(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, sessionId: session.start.sessionId, proxy: account.proxy)
        }
        activeSession = nil
    }

    private func disconnect(_ providerId: String) async {
        errorMessage = nil
        do {
            try await client.disconnectProviderOAuth(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, providerId: providerId, proxy: account.proxy)
            store.gatewaySettingsCache.invalidate(accountId: account.id, section: .models)
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - 6A.8 Quota Overview Pane

private struct QuotaOverviewPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardModelsGatewayProtocol

    @State private var overview: AccountQuotaOverview?
    @State private var loading = false

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text(l.t("供应商账号配额总览", "Account Quota Overview"))
                        .font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button(l.t("刷新", "Refresh")) { Task { await load(force: true) } }.controlSize(.small)
                }

                if loading && overview == nil {
                    ProgressView().padding()
                } else if let overview, !overview.providers.isEmpty {
                    ForEach(overview.providers) { provider in
                        GroupBox {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack {
                                    Text(provider.providerName ?? provider.provider)
                                        .font(.system(size: 13, weight: .semibold))
                                    if overview.profileProvider == provider.provider {
                                        Text(l.t("默认供应商", "Default"))
                                            .font(.system(size: 10, weight: .semibold))
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1)
                                            .background(Color.accentColor.opacity(0.15))
                                            .clipShape(Capsule())
                                    }
                                    Spacer()
                                }
                                if provider.windows.isEmpty {
                                    Text(provider.notes.first ?? l.t("此供应商未返回额度窗口数据", "No quota window data reported"))
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(.secondary)
                                } else {
                                    ForEach(provider.windows) { w in
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack {
                                                Text(w.label).font(.system(size: 12))
                                                Spacer()
                                                Text(l.t(String(format: "%.0f%% 剩余", w.remainingPercent), String(format: "%.0f%% left", w.remainingPercent)))
                                                    .font(.system(size: 11.5, design: .monospaced))
                                                    .foregroundStyle(w.remainingPercent < 20 ? .orange : .secondary)
                                            }
                                            ProgressView(value: w.remainingPercent / 100.0)
                                        }
                                    }
                                }
                            }
                            .padding(4)
                        }
                    }
                } else {
                    Text(l.t("暂无可展示的供应商配额信息。", "No provider quota information available."))
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                }
            }
            .padding(16)
        }
        .task { await load(force: false) }
    }

    private func load(force: Bool) async {
        loading = true
        overview = try? await store.loadAccountQuotaOverview(for: bot, forceRefresh: force)
        loading = false
    }
}

// MARK: - Inline Session Model & Reasoning Effort Picker Popover (ChatView Toolbar)

public struct SessionModelPickerPopover: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile

    @State private var catalog: ModelCatalog?
    @State private var quota: AccountQuotaOverview?
    @State private var query: String = ""
    @State private var loading = false
    @State private var errorMessage: String?

    private var currentEffort: ReasoningEffort {
        store.sessionModelByBot[bot.id]?.reasoningEffort ?? .medium
    }

    private var filtered: [ModelOption] {
        let all = catalog?.options ?? []
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return all }
        return all.filter { $0.model.lowercased().contains(q) || $0.provider.lowercased().contains(q) }
    }

    public var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(l.t("会话模型与推理强度", "Session Model & Reasoning"))
                    .font(.system(size: 13, weight: .semibold))
                Spacer()
                Button {
                    NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: bot.id)
                } label: {
                    Label(l.t("网关配置", "Config"), systemImage: "slider.horizontal.3")
                        .font(.system(size: 11))
                }
                .buttonStyle(.borderless)
            }

            if let errorMessage {
                Text(errorMessage).font(.system(size: 11)).foregroundStyle(.red)
            }

            // Reasoning effort quick selector
            Picker(l.t("推理", "Reasoning"), selection: Binding(
                get: { currentEffort },
                set: { next in
                    Task {
                        do {
                            try await store.switchSessionReasoningEffort(botId: bot.id, effort: next)
                        } catch {
                            errorMessage = error.localizedDescription
                        }
                    }
                }
            )) {
                ForEach([ReasoningEffort.none, .low, .medium, .high, .xhigh], id: \.self) { effort in
                    Text(effort.displayName).tag(effort)
                }
            }
            .pickerStyle(.segmented)
            .controlSize(.small)

            // Active provider quota badge
            if let activeProvider = bot.provider ?? catalog?.profileProvider,
               let pq = quota?.providers.first(where: { $0.provider == activeProvider }),
               let firstWindow = pq.windows.first {
                HStack(spacing: 6) {
                    Image(systemName: "gauge.medium")
                        .font(.system(size: 10.5))
                        .foregroundStyle(firstWindow.remainingPercent < 20 ? .orange : .secondary)
                    Text("\(pq.providerName ?? pq.provider) · \(firstWindow.label): \(Int(firstWindow.remainingPercent))%")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Color.primary.opacity(0.05))
                .clipShape(RoundedRectangle(cornerRadius: 6))
            }

            TextField(l.t("搜索可用模型…", "Search models…"), text: $query)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)

            if loading && catalog == nil {
                HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.padding(.vertical, 12)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 3) {
                        ForEach(filtered.prefix(60)) { opt in
                            let selected = opt.model == (bot.model ?? catalog?.profileModel)
                            Button {
                                Task {
                                    do {
                                        try await store.switchSessionModel(botId: bot.id, model: opt.model, provider: opt.provider)
                                    } catch {
                                        errorMessage = error.localizedDescription
                                    }
                                }
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(opt.model)
                                            .font(.system(size: 12, weight: selected ? .semibold : .regular, design: .monospaced))
                                            .lineLimit(1)
                                        Text(opt.providerName)
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if selected {
                                        Image(systemName: "checkmark").foregroundStyle(Color.accentColor)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(selected ? Color.accentColor.opacity(0.1) : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 6))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 220)
            }
        }
        .padding(12)
        .frame(width: 340)
        .task {
            loading = true
            catalog = try? await store.loadModelCatalog(for: bot, forceRefresh: false)
            quota = try? await store.loadAccountQuotaOverview(for: bot, forceRefresh: false)
            loading = false
        }
    }
}
