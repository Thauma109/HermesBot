import AppKit
import HermesCore
import SwiftUI

// MARK: - Connect Gateway Sheet

public struct ConnectGatewaySheet: View {
    @Bindable var store: WorkspaceStore
    @Environment(\.dismiss) private var dismiss

    @State private var mode: AuthMode = .dashboard
    @State private var baseURL: String = ""
    @State private var username: String = ""
    @State private var password: String = ""
    @State private var apiKey: String = ""
    @State private var displayName: String = ""
    @State private var modelName: String = "hermes-agent"
    @State private var useLocalEnvKey: Bool = false
    @State private var proxyMode: ProxyMode = .direct
    @State private var proxyURL: String = ""
    @State private var localEnv: LocalHermesEnvInfo?
    @State private var electronGateways: [ElectronImportedGateway] = []
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    public var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(l.t("接入 Hermes 网关", "Connect Hermes Gateway"))
                    .font(.system(size: 16, weight: .semibold))
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }

            Picker("", selection: $mode) {
                Text("Hermes Dashboard").tag(AuthMode.dashboard)
                Text("API Key (API Server)").tag(AuthMode.apiKey)
            }
            .pickerStyle(.segmented)

            if !electronGateways.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Label(
                        l.t("检测到旧版 Electron 网关元数据（不含密码/密文），可一键预填：", "Detected Electron gateway metadata (no secrets); click to pre-fill:"),
                        systemImage: "arrow.triangle.2.circlepath.circle"
                    )
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(electronGateways) { item in
                                Button {
                                    applyImportedGateway(item)
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: item.authMode == .dashboard ? "network" : "key")
                                            .font(.system(size: 10.5))
                                        Text(item.dashboardUser.map { "\(item.displayName) (\($0))" } ?? item.displayName)
                                            .font(.system(size: 11.5))
                                            .lineLimit(1)
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                        }
                    }
                }
            }

            Form {
                if mode == .dashboard {
                    TextField(l.t("Dashboard 地址 (HTTPS)", "Dashboard URL (HTTPS)"), text: $baseURL, prompt: Text("https://hermes.example.com"))
                    TextField(l.t("用户名", "Username"), text: $username)
                    SecureField(l.t("密码", "Password"), text: $password)
                    Picker(l.t("代理", "Proxy"), selection: $proxyMode) {
                        Text(l.t("跟随系统代理 / 直连", "System Proxy / Direct")).tag(ProxyMode.direct)
                        Text(l.t("自定义代理 (HTTP/SOCKS5)", "Custom Proxy")).tag(ProxyMode.custom)
                    }
                    if proxyMode == .custom {
                        TextField(l.t("代理地址", "Proxy URL"), text: $proxyURL, prompt: Text("socks5://127.0.0.1:7890"))
                    }
                } else {
                    if let localEnv {
                        HStack {
                            Label(l.t("检测到本机 ~/.hermes/.env (\(localEnv.baseURL))", "Detected ~/.hermes/.env (\(localEnv.baseURL))"), systemImage: "checkmark.seal.fill")
                                .font(.system(size: 12))
                                .foregroundStyle(.green)
                            Spacer()
                            Button(l.t("一键填入", "Use Local")) {
                                baseURL = localEnv.baseURL
                                useLocalEnvKey = localEnv.hasAPIKey
                                if displayName.isEmpty { displayName = "Local Hermes" }
                            }
                            .controlSize(.small)
                        }
                    }
                    TextField(l.t("API Server 地址", "API Server URL"), text: $baseURL, prompt: Text("http://127.0.0.1:8642"))
                    if !useLocalEnvKey {
                        SecureField(l.t("API Key（本地免鉴权可留空）", "API Key (optional for local)"), text: $apiKey)
                    } else {
                        Toggle(l.t("直接从 ~/.hermes/.env 导入 API_SERVER_KEY", "Import API_SERVER_KEY from ~/.hermes/.env"), isOn: $useLocalEnvKey)
                    }
                    TextField(l.t("显示名称", "Display Name"), text: $displayName, prompt: Text("Hermes"))
                    TextField(l.t("默认模型", "Model"), text: $modelName)

                    Picker(l.t("代理", "Proxy"), selection: $proxyMode) {
                        Text(l.t("跟随系统代理 / 直连", "System Proxy / Direct")).tag(ProxyMode.direct)
                        Text(l.t("自定义代理 (HTTP/SOCKS5)", "Custom Proxy")).tag(ProxyMode.custom)
                    }
                    if proxyMode == .custom {
                        TextField(l.t("代理地址", "Proxy URL"), text: $proxyURL, prompt: Text("socks5://127.0.0.1:7890"))
                    }
                }
            }
            .formStyle(.grouped)

            if let errorMessage {
                Text(errorMessage)
                    .font(.system(size: 12))
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }

            HStack {
                Text(l.t("凭据仅通过 macOS 钥匙串本地加密保存。", "Credentials are stored encrypted in macOS Keychain."))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                Spacer()
                Button(l.t("取消", "Cancel")) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button {
                    submit()
                } label: {
                    if isSubmitting {
                        ProgressView().controlSize(.small)
                    } else {
                        Text(l.t("连接", "Connect"))
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(isSubmitting || baseURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(18)
        .frame(width: 470)
        .onAppear {
            localEnv = HermesValidation.detectLocalHermesEnv()
            electronGateways = store.discoverElectronGateways()
        }
    }

    private func applyImportedGateway(_ item: ElectronImportedGateway) {
        mode = item.authMode
        baseURL = item.baseURL
        displayName = item.displayName
        if let user = item.dashboardUser {
            username = user
        }
        if let model = item.model, !model.isEmpty {
            modelName = model
        }
        errorMessage = nil
    }

    private func submit() {
        errorMessage = nil
        isSubmitting = true
        let resolvedProxy = ProxyConfig(mode: proxyMode, url: proxyURL)
        Task {
            do {
                if mode == .dashboard {
                    try await store.connectDashboard(
                        baseURL: baseURL,
                        username: username,
                        password: password,
                        proxy: resolvedProxy
                    )
                } else {
                    try await store.connectAPIKey(
                        baseURL: baseURL,
                        apiKey: apiKey.isEmpty ? nil : apiKey,
                        useLocalEnvKey: useLocalEnvKey,
                        displayName: displayName,
                        model: modelName,
                        proxy: resolvedProxy
                    )
                }
                dismiss()
            } catch {
                errorMessage = error.localizedDescription
            }
            isSubmitting = false
        }
    }
}

// MARK: - 42-Shape Bot Avatar Studio Sheet

public struct BotAvatarStudioSheet: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    @Environment(\.dismiss) private var dismiss

    @State private var shape: String
    @State private var color: String
    @State private var eyes: BotEyeStyle

    public init(store: WorkspaceStore, bot: BotProfile) {
        self.store = store
        self.bot = bot
        _shape = State(initialValue: bot.avatar.shape)
        _color = State(initialValue: bot.avatar.color)
        _eyes = State(initialValue: bot.avatar.eyes)
    }

    private var previewAvatar: BotAvatarConfig {
        BotAvatarConfig(shape: shape, color: color, eyes: eyes)
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 16) {
            HStack {
                Text(l.t("Bot 造型工坊（42 种原创造型）", "Avatar Studio (42 Original Shapes)"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }

            HStack(spacing: 20) {
                VStack(spacing: 8) {
                    HermesFaceView(avatar: previewAvatar, state: .idle, size: 88, animated: true, followCursor: true)
                    Text(bot.title)
                        .font(.system(size: 13, weight: .medium))
                    Text("\(shape) · \(color)")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                .frame(width: 140)

                VStack(alignment: .leading, spacing: 10) {
                    Text(l.t("配色（11 套）", "Palette (11 Colors)"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                    HStack(spacing: 8) {
                        ForEach(HermesFaceCatalog.colors) { spec in
                            Button {
                                color = spec.id
                            } label: {
                                Circle()
                                    .fill(spec.color)
                                    .frame(width: 22, height: 22)
                                    .overlay(
                                        Circle()
                                            .strokeBorder(color == spec.id ? Color.accentColor : Color.primary.opacity(0.18), lineWidth: color == spec.id ? 2.5 : 1)
                                    )
                            }
                            .buttonStyle(.plain)
                            .help(spec.label)
                        }
                    }

                    Picker(l.t("眼色", "Eyes"), selection: $eyes) {
                        Text(l.t("自动", "Auto")).tag(BotEyeStyle.auto)
                        Text(l.t("黑眼", "Black")).tag(BotEyeStyle.black)
                        Text(l.t("白眼", "White")).tag(BotEyeStyle.white)
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 220)
                }
            }

            Divider()

            ScrollView {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 7), spacing: 8) {
                    ForEach(HermesFaceCatalog.allShapes, id: \.self) { candidate in
                        Button {
                            shape = candidate
                        } label: {
                            VStack(spacing: 4) {
                                HermesFaceView(
                                    avatar: BotAvatarConfig(shape: candidate, color: color, eyes: eyes),
                                    state: .idle,
                                    size: 36,
                                    animated: false,
                                    followCursor: false
                                )
                                Text(candidate)
                                    .font(.system(size: 10))
                                    .lineLimit(1)
                                    .foregroundStyle(.secondary)
                            }
                            .padding(6)
                            .frame(maxWidth: .infinity)
                            .background(shape == candidate ? Color.accentColor.opacity(0.16) : Color.primary.opacity(0.03))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8)
                                    .stroke(shape == candidate ? Color.accentColor : Color.clear, lineWidth: 1.5)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .frame(height: 240)

            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { dismiss() }
                Button(l.t("保存造型", "Save Avatar")) {
                    store.updateBotAvatar(botId: bot.id, avatar: previewAvatar)
                    dismiss()
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(18)
        .frame(width: 560)
    }
}

// MARK: - Command Palette (⌘K)

public struct CommandPaletteSheet: View {
    @Bindable var store: WorkspaceStore
    @Binding var showConnectSheet: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private var matchingBots: [BotProfile] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return store.bots }
        return store.bots.filter { $0.title.lowercased().contains(q) || $0.groupName.lowercased().contains(q) }
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                TextField(l.t("跳转 Bot 或执行快捷命令…", "Jump to bot or run command…"), text: $query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 14))
            }
            .padding(12)

            Divider()

            List {
                Section(l.t("快捷操作", "Quick Actions")) {
                    Button {
                        dismiss()
                        showConnectSheet = true
                    } label: {
                        Label(l.t("接入新的 Hermes 网关", "Connect New Hermes Gateway"), systemImage: "plus.circle")
                    }
                    .buttonStyle(.plain)

                    if let bot = store.selectedBot {
                        Button {
                            store.createNewSession(for: bot.id)
                            dismiss()
                        } label: {
                            Label(l.t("在 \(bot.title) 中新建对话", "New Chat in \(bot.title)"), systemImage: "square.and.pencil")
                        }
                        .buttonStyle(.plain)
                    }
                }

                if !matchingBots.isEmpty {
                    Section(l.t("切换 Bot", "Switch Bot")) {
                        ForEach(matchingBots) { bot in
                            Button {
                                store.selectBot(bot.id)
                                dismiss()
                            } label: {
                                HStack(spacing: 8) {
                                    HermesFaceView(avatar: bot.avatar, state: .idle, size: 22, animated: false, followCursor: false)
                                    Text(bot.title)
                                    Spacer()
                                    Text(bot.groupName)
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .frame(height: 280)
        }
        .frame(width: 440)
    }
}

// MARK: - Native macOS Settings Window (⌘,)

public struct HermesSettingsView: View {
    @Bindable var store: WorkspaceStore
    @State private var showConnect = false
    @State private var iuiSyncStatus: String?
    @State private var isSyncingIUI = false

    public var body: some View {
        let l = store.l10n
        TabView {
            // General tab
            Form {
                Picker(l.t("界面语言", "Language"), selection: Binding(
                    get: { store.preferences.language },
                    set: { store.preferences.language = $0; store.scheduleSave() }
                )) {
                    Text(l.t("跟随 macOS 系统", "Follow System")).tag(AppLanguage.system)
                    Text("简体中文").tag(AppLanguage.zhHans)
                    Text("English").tag(AppLanguage.english)
                }

                Picker(l.t("用户气泡配色", "User Bubble Theme"), selection: Binding(
                    get: { store.preferences.bubbleStyle },
                    set: { store.preferences.bubbleStyle = $0; store.scheduleSave() }
                )) {
                    Text(l.t("系统强调色", "System Accent")).tag(BubbleStylePreset.classic)
                    Text(l.t("深海蓝", "Ocean")).tag(BubbleStylePreset.ocean)
                    Text(l.t("石墨灰", "Graphite")).tag(BubbleStylePreset.graphite)
                    Text(l.t("森林绿", "Forest")).tag(BubbleStylePreset.forest)
                }

                Toggle(l.t("丝滑流式向下羽化渐现", "Smooth downward-feather streaming reveal"), isOn: Binding(
                    get: { store.preferences.smoothStreaming },
                    set: { store.preferences.smoothStreaming = $0; store.scheduleSave() }
                ))

                Toggle(l.t("按 Return 发送消息（Shift+Return 换行）", "Press Return to send (Shift+Return for newline)"), isOn: Binding(
                    get: { store.preferences.sendOnEnter },
                    set: { store.preferences.sendOnEnter = $0; store.scheduleSave() }
                ))

                Section(l.t("Intelligent UI", "Intelligent UI")) {
                    Toggle(l.t("启用内联 Intelligent UI 微件与原生 Swift Charts", "Enable inline Intelligent UI widgets & Swift Charts"), isOn: Binding(
                        get: { store.preferences.intelligentUIEnabled },
                        set: { store.preferences.intelligentUIEnabled = $0; store.scheduleSave() }
                    ))
                    Toggle(l.t("启用 WKWebView 严格沙箱（iui-html）", "Enable strict WKWebView sandbox (iui-html)"), isOn: Binding(
                        get: { store.preferences.intelligentUIHtmlSandboxEnabled },
                        set: { store.preferences.intelligentUIHtmlSandboxEnabled = $0; store.scheduleSave() }
                    ))
                    .disabled(!store.preferences.intelligentUIEnabled)

                    HStack {
                        Button {
                            isSyncingIUI = true
                            Task {
                                let res = await store.syncIntelligentUISkillToAllGateways()
                                iuiSyncStatus = l.t(
                                    "同步完成：更新 \(res.synced) · 已最新 \(res.skipped)" + (res.failed > 0 ? " · 失败 \(res.failed)" : ""),
                                    "Synced: \(res.synced) updated · \(res.skipped) up-to-date" + (res.failed > 0 ? " · \(res.failed) failed" : "")
                                )
                                isSyncingIUI = false
                            }
                        } label: {
                            Label(l.t("同步 intelligent-ui 技能到网关", "Sync intelligent-ui Skill to Gateways"), systemImage: "arrow.triangle.2.circlepath")
                        }
                        .disabled(isSyncingIUI)
                        if let iuiSyncStatus {
                            Text(iuiSyncStatus).font(.system(size: 11)).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .formStyle(.grouped)
            .tabItem {
                Label(l.t("通用", "General"), systemImage: "gearshape")
            }

            // Gateways tab
            VStack(spacing: 0) {
                if store.accounts.isEmpty {
                    VStack(spacing: 10) {
                        Spacer()
                        Text(l.t("尚未接入任何网关", "No gateways connected"))
                            .foregroundStyle(.secondary)
                        Button(l.t("接入网关", "Connect Gateway")) { showConnect = true }
                            .buttonStyle(.borderedProminent)
                        Spacer()
                    }
                } else {
                    List {
                        ForEach(store.accounts) { acc in
                            HStack(spacing: 10) {
                                Image(systemName: acc.authMode == .dashboard ? "server.rack" : "key.fill")
                                    .foregroundStyle(acc.signedIn ? Color.accentColor : Color.orange)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(acc.displayName)
                                        .font(.system(size: 13, weight: .semibold))
                                    Text(acc.baseURL)
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                if acc.authMode == .dashboard {
                                    Button(l.t("配置", "Configure")) {
                                        let botId = store.bots.first(where: { $0.accountId == acc.id })?.id
                                        NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: botId)
                                    }
                                    .controlSize(.small)

                                    Button(l.t("同步", "Sync")) {
                                        Task { try? await store.syncDashboardProfiles(accountId: acc.id) }
                                    }
                                    .controlSize(.small)

                                    if let webURL = HermesValidation.safeExternalHTTPURL(acc.baseURL) {
                                        Button(l.t("网页配置", "Web")) {
                                            NSWorkspace.shared.open(webURL)
                                        }
                                        .controlSize(.small)
                                    }
                                }
                                Button(l.t("删除", "Remove"), role: .destructive) {
                                    Task { await store.deleteGateway(accountId: acc.id) }
                                }
                                .controlSize(.small)
                            }
                            .padding(.vertical, 4)
                        }
                    }
                    HStack {
                        Spacer()
                        Button(l.t("新增网关…", "Add Gateway…")) { showConnect = true }
                    }
                    .padding(10)
                }
            }
            .tabItem {
                Label(l.t("网关", "Gateways"), systemImage: "network")
            }
            .sheet(isPresented: $showConnect) {
                ConnectGatewaySheet(store: store)
            }
        }
        .frame(width: 520, height: 340)
    }
}
