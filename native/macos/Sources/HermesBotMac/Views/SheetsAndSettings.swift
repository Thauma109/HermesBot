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

// MARK: - Command Palette (⌘K — Spotlight Style with Hover & Keyboard Navigation)

public struct CommandPaletteSheet: View {
    @Bindable var store: WorkspaceStore
    @Binding var showConnectSheet: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var selectedIndex = 0
    @FocusState private var searchFocused: Bool

    private enum PaletteEntry: Identifiable {
        case bot(BotProfile)
        case newChat(BotProfile)
        case connectGateway
        case gatewayConfig(String?)

        var id: String {
            switch self {
            case .bot(let b): return "bot::\(b.id)"
            case .newChat(let b): return "new::\(b.id)"
            case .connectGateway: return "action::connect"
            case .gatewayConfig: return "action::gwconfig"
            }
        }
    }

    private var entries: [PaletteEntry] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var out: [PaletteEntry] = []
        let bots = store.sidebarOrderedBots.filter {
            q.isEmpty
                || $0.title.lowercased().contains(q)
                || $0.groupName.lowercased().contains(q)
                || ($0.lastPreview?.lowercased().contains(q) ?? false)
        }
        for b in bots {
            out.append(.bot(b))
        }
        if q.isEmpty || "新建对话new chat".contains(q), let selected = store.selectedBot {
            out.append(.newChat(selected))
        }
        if q.isEmpty || "网关配置gateway config".contains(q),
           store.accounts.contains(where: { $0.authMode == .dashboard && $0.signedIn }) {
            out.append(.gatewayConfig(store.selectedBot?.id))
        }
        if q.isEmpty || "接入网关connect gateway".contains(q) {
            out.append(.connectGateway)
        }
        return out
    }

    public var body: some View {
        let l = store.l10n
        let currentEntries = entries
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(HermesTheme.inkMuted)
                TextField(l.t("搜索或跳转 Bot、执行命令…", "Search or jump to a bot…"), text: $query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 14.5))
                    .foregroundStyle(HermesTheme.ink)
                    .focused($searchFocused)
                    .onSubmit {
                        if currentEntries.indices.contains(selectedIndex) {
                            runEntry(currentEntries[selectedIndex])
                        }
                    }
                if !query.isEmpty {
                    HermesQuietIconButton(systemName: "xmark.circle.fill", help: l.t("清空", "Clear"), size: 22, iconSize: 12) {
                        query = ""
                    }
                }
                Text("ESC")
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .foregroundStyle(HermesTheme.inkMuted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(HermesTheme.hover, in: RoundedRectangle(cornerRadius: 4))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)

            Rectangle().fill(HermesTheme.line).frame(height: 0.5)

            ScrollView {
                LazyVStack(spacing: 2) {
                    if currentEntries.isEmpty {
                        Text(l.t("没有匹配的 Bot 或命令", "No matching bots or commands"))
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.inkMuted)
                            .padding(.vertical, 28)
                    } else {
                        ForEach(Array(currentEntries.enumerated()), id: \.element.id) { idx, entry in
                            PaletteRowView(
                                entry: entry,
                                isHighlighted: idx == selectedIndex,
                                l10n: l,
                                onHover: { hovering in
                                    if hovering { selectedIndex = idx }
                                },
                                onSelect: { runEntry(entry) }
                            )
                        }
                    }
                }
                .padding(8)
            }
            .frame(height: 300)
        }
        .background(HermesTheme.surface)
        .frame(width: 480)
        .onAppear {
            selectedIndex = 0
            searchFocused = true
        }
        .onChange(of: query) { _, _ in
            selectedIndex = 0
        }
        .onKeyPress(.downArrow) {
            if !currentEntries.isEmpty {
                selectedIndex = (selectedIndex + 1) % currentEntries.count
            }
            return .handled
        }
        .onKeyPress(.upArrow) {
            if !currentEntries.isEmpty {
                selectedIndex = (selectedIndex - 1 + currentEntries.count) % currentEntries.count
            }
            return .handled
        }
        .onKeyPress(.escape) {
            dismiss()
            return .handled
        }
    }

    private func runEntry(_ entry: PaletteEntry) {
        switch entry {
        case .bot(let bot):
            store.selectBot(bot.id)
            dismiss()
            NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
        case .newChat(let bot):
            store.createNewSession(for: bot.id)
            dismiss()
            NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
        case .connectGateway:
            dismiss()
            showConnectSheet = true
        case .gatewayConfig(let botId):
            dismiss()
            NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: botId)
        }
    }

    private struct PaletteRowView: View {
        let entry: PaletteEntry
        let isHighlighted: Bool
        let l10n: L10n
        let onHover: (Bool) -> Void
        let onSelect: () -> Void

        var body: some View {
            Button(action: onSelect) {
                HStack(spacing: 10) {
                    switch entry {
                    case .bot(let bot):
                        HermesFaceView(avatar: bot.avatar, state: .idle, size: 26, animated: false, followCursor: false)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(bot.title)
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(HermesTheme.ink)
                            if let preview = bot.lastPreview, !preview.isEmpty {
                                Text(preview)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(HermesTheme.inkMuted)
                                    .lineLimit(1)
                            }
                        }
                        Spacer()
                        Text(bot.groupName)
                            .font(.system(size: 11))
                            .foregroundStyle(HermesTheme.inkFaint)
                    case .newChat(let bot):
                        Image(systemName: "square.and.pencil")
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.inkSecondary)
                            .frame(width: 26)
                        Text(l10n.t("在 \(bot.title) 中开启新对话", "New chat in \(bot.title)"))
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.ink)
                        Spacer()
                        Text("⌘N").font(.system(size: 11, design: .monospaced)).foregroundStyle(HermesTheme.inkFaint)
                    case .gatewayConfig:
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.inkSecondary)
                            .frame(width: 26)
                        Text(l10n.t("打开 Hermes 网关配置", "Open Hermes Gateway Configuration"))
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.ink)
                        Spacer()
                        Text("⌘⇧,").font(.system(size: 11, design: .monospaced)).foregroundStyle(HermesTheme.inkFaint)
                    case .connectGateway:
                        Image(systemName: "plus.circle")
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.inkSecondary)
                            .frame(width: 26)
                        Text(l10n.t("接入新的 Hermes 网关", "Connect New Hermes Gateway"))
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.ink)
                        Spacer()
                        Text("⌘⇧G").font(.system(size: 11, design: .monospaced)).foregroundStyle(HermesTheme.inkFaint)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(isHighlighted ? HermesTheme.raised : Color.clear, in: RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover(perform: onHover)
            .hermesPointerCursor()
        }
    }
}

// MARK: - In-App Hermes Settings Sheet (mirrors Electron SettingsView)

public struct HermesSettingsSheet: View {
    @Bindable var store: WorkspaceStore
    @Binding var showConnectSheet: Bool
    @Environment(\.dismiss) private var dismiss

    @State private var selectedSection: Section = .accounts
    @State private var iuiSyncStatus: String?
    @State private var isSyncingIUI = false

    private enum Section: String, CaseIterable, Identifiable {
        case accounts
        case appearance
        case general
        var id: String { rawValue }
    }

    public var body: some View {
        let l = store.l10n
        HStack(spacing: 0) {
            // Left nav
            VStack(alignment: .leading, spacing: 4) {
                Text(l.t("设置", "Settings"))
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(HermesTheme.ink)
                    .padding(.horizontal, 10)
                    .padding(.top, 16)
                    .padding(.bottom, 10)

                navItem(.accounts, icon: "server.rack", title: l.t("网关与账号", "Gateways"))
                navItem(.appearance, icon: "paintpalette", title: l.t("外观与气泡", "Appearance"))
                navItem(.general, icon: "slider.horizontal.3", title: l.t("通用与快捷键", "General"))

                Spacer()

                if store.accounts.contains(where: { $0.authMode == .dashboard && $0.signedIn }) {
                    HermesSurfaceButton(variant: .secondary, height: 32, fullWidth: true) {
                        dismiss()
                        NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: store.selectedBot?.id)
                    } label: {
                        Label(l.t("完整网关配置", "Gateway Config"), systemImage: "gearshape")
                            .font(.system(size: 12, weight: .medium))
                    }
                    .padding(.horizontal, 8)
                    .padding(.bottom, 14)
                }
            }
            .padding(.horizontal, 8)
            .frame(width: 176)
            .background(HermesTheme.canvas)

            Rectangle().fill(HermesTheme.line).frame(width: 0.5)

            // Right content
            VStack(spacing: 0) {
                HStack {
                    Text(sectionTitle(l: l))
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(HermesTheme.ink)
                    Spacer()
                    HermesQuietIconButton(systemName: "xmark", help: l.t("关闭", "Close"), size: 28, iconSize: 12) {
                        dismiss()
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 14)

                Rectangle().fill(HermesTheme.line).frame(height: 0.5)

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        switch selectedSection {
                        case .accounts:
                            accountsContent(l: l)
                        case .appearance:
                            appearanceContent(l: l)
                        case .general:
                            generalContent(l: l)
                        }
                    }
                    .padding(20)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(HermesTheme.main)
        }
        .frame(width: 680, height: 460)
    }

    @ViewBuilder
    private func navItem(_ section: Section, icon: String, title: String) -> some View {
        SettingsNavButton(icon: icon, title: title, isActive: selectedSection == section) {
            selectedSection = section
        }
    }

    private func sectionTitle(l: L10n) -> String {
        switch selectedSection {
        case .accounts: return l.t("网关与账号", "Gateways & Accounts")
        case .appearance: return l.t("外观与气泡", "Appearance & Bubbles")
        case .general: return l.t("通用与快捷键", "General & Shortcuts")
        }
    }

    @ViewBuilder
    private func accountsContent(l: L10n) -> some View {
        HStack {
            Text(l.t("已接入网关 (\(store.accounts.count))", "Connected Gateways (\(store.accounts.count))"))
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(HermesTheme.inkSecondary)
            Spacer()
            HermesSurfaceButton(variant: .primary, height: 30) {
                dismiss()
                showConnectSheet = true
            } label: {
                Label(l.t("新增网关", "Add Gateway"), systemImage: "plus")
                    .font(.system(size: 12, weight: .medium))
            }
        }

        if store.accounts.isEmpty {
            Text(l.t("尚未接入任何 Hermes 网关。", "No Hermes gateways connected yet."))
                .font(.system(size: 13))
                .foregroundStyle(HermesTheme.inkMuted)
                .padding(.vertical, 24)
        } else {
            ForEach(store.accounts) { acc in
                HStack(spacing: 10) {
                    Circle()
                        .fill(acc.signedIn && !acc.authExpired ? HermesTheme.statusOnline : HermesTheme.statusAttention)
                        .frame(width: 8, height: 8)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(acc.displayName)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(HermesTheme.ink)
                        Text(acc.baseURL)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(HermesTheme.inkMuted)
                    }
                    Spacer()
                    if acc.authMode == .dashboard {
                        HermesSurfaceButton(variant: .secondary, height: 28) {
                            let botId = store.bots.first(where: { $0.accountId == acc.id })?.id
                            dismiss()
                            NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: botId)
                        } label: {
                            Text(l.t("配置", "Configure")).font(.system(size: 12, weight: .medium))
                        }
                        HermesSurfaceButton(variant: .secondary, height: 28) {
                            Task { try? await store.syncDashboardProfiles(accountId: acc.id) }
                        } label: {
                            Text(l.t("同步", "Sync")).font(.system(size: 12, weight: .medium))
                        }
                    }
                    HermesQuietIconButton(systemName: "trash", help: l.t("移除网关", "Remove gateway"), size: 28, iconSize: 12, tint: HermesTheme.statusError) {
                        Task { await store.deleteGateway(accountId: acc.id) }
                    }
                }
                .padding(12)
                .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(HermesTheme.line, lineWidth: 0.5))
            }
        }
    }

    @ViewBuilder
    private func appearanceContent(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("界面语言", "Language")).font(.system(size: 13)).foregroundStyle(HermesTheme.ink)
                Spacer()
                Picker("", selection: Binding(
                    get: { store.preferences.language },
                    set: { store.preferences.language = $0; store.scheduleSave() }
                )) {
                    Text(l.t("跟随系统", "Follow System")).tag(AppLanguage.system)
                    Text("简体中文").tag(AppLanguage.zhHans)
                    Text("English").tag(AppLanguage.english)
                }
                .labelsHidden()
                .frame(width: 150)
            }

            Rectangle().fill(HermesTheme.line).frame(height: 0.5)

            HStack {
                Text(l.t("用户气泡配色", "User Bubble Color")).font(.system(size: 13)).foregroundStyle(HermesTheme.ink)
                Spacer()
                Picker("", selection: Binding(
                    get: { store.preferences.bubbleStyle },
                    set: { store.preferences.bubbleStyle = $0; store.scheduleSave() }
                )) {
                    Text(l.t("经典深墨 (默认)", "Classic Ink")).tag(BubbleStylePreset.classic)
                    Text(l.t("深海蓝", "Ocean")).tag(BubbleStylePreset.ocean)
                    Text(l.t("石墨灰", "Graphite")).tag(BubbleStylePreset.graphite)
                    Text(l.t("森林绿", "Forest")).tag(BubbleStylePreset.forest)
                }
                .labelsHidden()
                .frame(width: 150)
            }

            Rectangle().fill(HermesTheme.line).frame(height: 0.5)

            Toggle(l.t("丝滑流式向下羽化渐现", "Smooth downward-feather streaming reveal"), isOn: Binding(
                get: { store.preferences.smoothStreaming },
                set: { store.preferences.smoothStreaming = $0; store.scheduleSave() }
            ))
            .font(.system(size: 13))
        }
        .padding(14)
        .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(HermesTheme.line, lineWidth: 0.5))
    }

    @ViewBuilder
    private func generalContent(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Toggle(l.t("按 Return 发送消息（Shift+Return 换行）", "Press Return to send (Shift+Return for newline)"), isOn: Binding(
                get: { store.preferences.sendOnEnter },
                set: { store.preferences.sendOnEnter = $0; store.scheduleSave() }
            ))
            .font(.system(size: 13))

            Rectangle().fill(HermesTheme.line).frame(height: 0.5)

            Toggle(l.t("启用内联 Intelligent UI 微件", "Enable inline Intelligent UI widgets"), isOn: Binding(
                get: { store.preferences.intelligentUIEnabled },
                set: { store.preferences.intelligentUIEnabled = $0; store.scheduleSave() }
            ))
            .font(.system(size: 13))

            Toggle(l.t("启用 WKWebView 严格沙箱（iui-html）", "Enable strict WKWebView sandbox (iui-html)"), isOn: Binding(
                get: { store.preferences.intelligentUIHtmlSandboxEnabled },
                set: { store.preferences.intelligentUIHtmlSandboxEnabled = $0; store.scheduleSave() }
            ))
            .font(.system(size: 13))
            .disabled(!store.preferences.intelligentUIEnabled)

            HStack(spacing: 10) {
                HermesSurfaceButton(variant: .secondary, height: 28, disabled: isSyncingIUI) {
                    isSyncingIUI = true
                    Task {
                        let res = await store.syncIntelligentUISkillToAllGateways()
                        iuiSyncStatus = l.t(
                            "同步完成：更新 \(res.synced) · 已最新 \(res.skipped)",
                            "Synced: \(res.synced) updated · \(res.skipped) up-to-date"
                        )
                        isSyncingIUI = false
                    }
                } label: {
                    Label(l.t("同步 intelligent-ui 技能", "Sync intelligent-ui Skill"), systemImage: "arrow.triangle.2.circlepath")
                        .font(.system(size: 12, weight: .medium))
                }
                if let iuiSyncStatus {
                    Text(iuiSyncStatus).font(.system(size: 11.5)).foregroundStyle(HermesTheme.inkMuted)
                }
            }
        }
        .padding(14)
        .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(HermesTheme.line, lineWidth: 0.5))

        // Keyboard shortcuts cheat sheet
        VStack(alignment: .leading, spacing: 8) {
            Text(l.t("快捷键", "Keyboard Shortcuts"))
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(HermesTheme.inkMuted)
            shortcutRow(l.t("切换第 1–9 个 Bot", "Switch to Bot 1–9"), "⌘1–9")
            shortcutRow(l.t("上 / 下一个 Bot", "Previous / Next Bot"), "⌥↑ / ⌥↓")
            shortcutRow(l.t("搜索与跳转", "Search & Jump"), "⌘K")
            shortcutRow(l.t("展开 / 收起右栏详情", "Toggle Details Panel"), "⌘I")
            shortcutRow(l.t("新建对话", "New Conversation"), "⌘N")
            shortcutRow(l.t("同步当前会话", "Sync Conversation"), "⌘R")
            shortcutRow(l.t("网关配置", "Gateway Configuration"), "⌘⇧,")
        }
        .padding(14)
        .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(HermesTheme.line, lineWidth: 0.5))
    }

    @ViewBuilder
    private func shortcutRow(_ label: String, _ key: String) -> some View {
        HStack {
            Text(label).font(.system(size: 12.5)).foregroundStyle(HermesTheme.ink)
            Spacer()
            Text(key)
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .foregroundStyle(HermesTheme.inkSecondary)
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(HermesTheme.hover, in: RoundedRectangle(cornerRadius: 5))
        }
    }
}

private struct SettingsNavButton: View {
    let icon: String
    let title: String
    let isActive: Bool
    let action: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12.5))
                    .foregroundStyle(isActive ? HermesTheme.ink : HermesTheme.inkSecondary)
                    .frame(width: 18)
                Text(title)
                    .font(.system(size: 13, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(HermesTheme.ink)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(isActive ? HermesTheme.raised : (isHovered ? HermesTheme.rowHover : Color.clear), in: RoundedRectangle(cornerRadius: 9))
            .animation(.easeOut(duration: 0.12), value: isHovered)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .hermesPointerCursor()
    }
}

// MARK: - Native macOS Settings Scene (⌘,)

public struct HermesSettingsView: View {
    @Bindable var store: WorkspaceStore
    @State private var showConnect = false

    public var body: some View {
        HermesSettingsSheet(store: store, showConnectSheet: $showConnect)
            .sheet(isPresented: $showConnect) {
                ConnectGatewaySheet(store: store)
            }
    }
}
