import AppKit
import HermesCore
import SwiftUI

/// 1:1 native macOS replica of Electron `InfoPanel.tsx` & `HermesSessionsSection.tsx`:
/// Centered `BotIdentity` hero + top-right `✕` close button + 3-column pill tabs (`概览` / `进度` / `管理`).
public struct InspectorView: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    @Binding var isPresented: Bool
    @Binding var avatarEditorBot: BotProfile?

    @State private var selectedTab: InspectorTab = .manage
    @State private var sessionSearch: String = ""
    @State private var renamingSession: SessionSummary?
    @State private var renameDraft: String = ""
    @State private var showModelPicker: Bool = false

    private enum InspectorTab: String, CaseIterable, Identifiable {
        case overview
        case progress
        case manage
        var id: String { rawValue }
    }

    private var account: AccountRecord? { store.account(for: bot) }
    private var isDisconnected: Bool {
        account?.signedIn == false || account?.authExpired == true
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            // Hero BotIdentity header + top-right X close button (matches InfoPanel.tsx:314-325)
            ZStack(alignment: .topTrailing) {
                WindowDragArea().frame(height: 36)

                VStack(spacing: 8) {
                    Button {
                        avatarEditorBot = bot
                    } label: {
                        HermesFaceView(
                            avatar: bot.avatar,
                            state: store.faceState(for: bot),
                            size: 56,
                            animated: true,
                            followCursor: false
                        )
                    }
                    .buttonStyle(.plain)
                    .help(l.t("更改造型与配色", "Bot appearance"))

                    VStack(spacing: 2) {
                        Text(bot.title)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(HermesTheme.ink)
                            .lineLimit(1)

                        if isDisconnected {
                            Text(l.t("登录已失效", "Auth expired"))
                                .font(.system(size: 11))
                                .foregroundStyle(HermesTheme.statusAttentionInk)
                        } else if let model = bot.model ?? account?.model {
                            Text(model)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(HermesTheme.inkMuted)
                                .lineLimit(1)
                        }
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 26)
                .padding(.bottom, 12)
                .padding(.horizontal, 36)

                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        isPresented = false
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(HermesTheme.inkMuted)
                        .frame(width: 26, height: 26)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(.top, 12)
                .padding(.trailing, 12)
                .help(l.t("关闭详情 (⌘I)", "Close details (⌘I)"))
            }

            // 3-column pill segmented tab bar (matches InfoPanel.tsx:176-201)
            HStack(spacing: 2) {
                tabPill(.overview, title: l.t("概览", "Overview"))
                tabPill(.progress, title: l.t("进度", "Progress"))
                tabPill(.manage, title: l.t("管理", "Manage"))
            }
            .padding(2)
            .background(HermesTheme.hover, in: RoundedRectangle(cornerRadius: 8))
            .padding(.horizontal, 14)
            .padding(.bottom, 12)

            Rectangle().fill(HermesTheme.line).frame(height: 0.5)

            switch selectedTab {
            case .overview:
                overviewTab(l: l)
            case .progress:
                progressTab(l: l)
            case .manage:
                manageTab(l: l)
            }
        }
        .background(HermesTheme.main)
        .alert(
            l.t("重命名会话", "Rename Session"),
            isPresented: Binding(
                get: { renamingSession != nil },
                set: { if !$0 { renamingSession = nil } }
            )
        ) {
            TextField(l.t("输入新标题", "Session title"), text: $renameDraft)
            Button(l.t("取消", "Cancel"), role: .cancel) {
                renamingSession = nil
            }
            Button(l.t("保存", "Save")) {
                if let target = renamingSession {
                    let nextTitle = renameDraft
                    renamingSession = nil
                    Task {
                        do {
                            try await store.renameSession(botId: bot.id, sessionId: target.id, newTitle: nextTitle)
                        } catch {
                            store.bannerError = error.localizedDescription
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func tabPill(_ tab: InspectorTab, title: String) -> some View {
        let isActive = selectedTab == tab
        Button {
            selectedTab = tab
        } label: {
            Text(title)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(isActive ? HermesTheme.ink : HermesTheme.inkSecondary)
                .frame(maxWidth: .infinity)
                .frame(height: 28)
                .background(isActive ? HermesTheme.surface : Color.clear, in: RoundedRectangle(cornerRadius: 6))
                .shadow(color: isActive ? .black.opacity(0.05) : .clear, radius: 2, y: 1)
        }
        .buttonStyle(.plain)
    }

    // MARK: - 1. Overview Tab (HermesServerSection parity)

    @ViewBuilder
    private func overviewTab(l: L10n) -> some View {
        let details = store.sessionDetailsByBot[bot.id]
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Connection & Model Card
                VStack(alignment: .leading, spacing: 10) {
                    Text(l.t("服务与模型", "Server & Model"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HermesTheme.inkMuted)

                    VStack(spacing: 8) {
                        infoRow(label: l.t("Profile", "Profile"), value: bot.profileName)
                        if let acc = account {
                            infoRow(label: l.t("网关", "Gateway"), value: acc.hostDisplay)
                            infoRow(label: l.t("接入方式", "Mode"), value: acc.authMode == .dashboard ? "Dashboard" : "API Key")
                        }
                        if let model = bot.model ?? account?.model {
                            HStack {
                                Text(l.t("模型", "Model"))
                                    .font(.system(size: 12))
                                    .foregroundStyle(HermesTheme.inkMuted)
                                Spacer()
                                if account?.authMode == .dashboard {
                                    Button {
                                        showModelPicker.toggle()
                                    } label: {
                                        HStack(spacing: 4) {
                                            Text(model)
                                                .font(.system(size: 12, design: .monospaced))
                                                .foregroundStyle(HermesTheme.ink)
                                                .lineLimit(1)
                                            Image(systemName: "chevron.up.chevron.down")
                                                .font(.system(size: 9))
                                                .foregroundStyle(HermesTheme.inkMuted)
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    .popover(isPresented: $showModelPicker, arrowEdge: .leading) {
                                        SessionModelPickerPopover(store: store, bot: bot)
                                    }
                                } else {
                                    Text(model)
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle(HermesTheme.ink)
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                    .padding(12)
                    .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(HermesTheme.line, lineWidth: 0.5))
                }

                // Context Usage
                if let usage = details?.usage, usage.limit > 0 {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(l.t("上下文占用", "Context Window"))
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(HermesTheme.inkMuted)
                            Spacer()
                            Text("\(usage.used) / \(usage.limit)")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(HermesTheme.inkMuted)
                        }
                        ProgressView(value: usage.ratio)
                            .tint(HermesTheme.accent600)
                    }
                    .padding(12)
                    .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(HermesTheme.line, lineWidth: 0.5))
                }

                if let acc = account, acc.authMode == .dashboard,
                   let url = HermesValidation.safeExternalHTTPURL(acc.baseURL) {
                    Button {
                        NSWorkspace.shared.open(url)
                    } label: {
                        Label(l.t("在浏览器中打开 Dashboard", "Open Dashboard in Browser"), systemImage: "safari")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(HermesTheme.ink)
                            .frame(maxWidth: .infinity)
                            .frame(height: 32)
                            .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(HermesTheme.line, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(14)
        }
    }

    // MARK: - 2. Progress Tab (HermesToolProgress parity)

    @ViewBuilder
    private func progressTab(l: L10n) -> some View {
        let tools = store.liveToolsByBot[bot.id] ?? []
        let subagents = store.subagentsByBot[bot.id] ?? []
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(l.t("工具执行进度", "Tool Progress"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(HermesTheme.inkMuted)

                    if tools.isEmpty {
                        Text(l.t("当前轮次没有工具调用。", "No active tool calls in this turn."))
                            .font(.system(size: 12))
                            .foregroundStyle(HermesTheme.inkMuted)
                    } else {
                        ForEach(tools) { tool in
                            HStack(alignment: .top, spacing: 8) {
                                Group {
                                    switch tool.status {
                                    case .running:
                                        ProgressView().controlSize(.mini)
                                    case .completed:
                                        Image(systemName: "checkmark.circle.fill").foregroundStyle(HermesTheme.statusOnline)
                                    case .errored:
                                        Image(systemName: "xmark.circle.fill").foregroundStyle(HermesTheme.statusError)
                                    case .unknown:
                                        Image(systemName: "wrench").foregroundStyle(HermesTheme.inkMuted)
                                    }
                                }
                                .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(tool.name)
                                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                                        .foregroundStyle(HermesTheme.ink)
                                    if let summary = tool.summary, !summary.isEmpty {
                                        Text(summary)
                                            .font(.system(size: 11))
                                            .foregroundStyle(HermesTheme.inkSecondary)
                                            .lineLimit(3)
                                    }
                                }
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 10))
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(HermesTheme.line, lineWidth: 0.5))
                        }
                    }
                }

                if !subagents.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(l.t("子代理任务 (\(subagents.count))", "Subagents (\(subagents.count))"))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(HermesTheme.inkMuted)
                        ForEach(subagents) { sub in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(sub.goal)
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(HermesTheme.ink)
                                    .lineLimit(2)
                                Text(sub.status)
                                    .font(.system(size: 11))
                                    .foregroundStyle(HermesTheme.inkMuted)
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 10))
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(HermesTheme.line, lineWidth: 0.5))
                        }
                    }
                }
            }
            .padding(14)
        }
    }

    // MARK: - 3. Manage Tab (GatewaySettingsButton + HermesSessionsSection + Quick Config Links)

    @ViewBuilder
    private func manageTab(l: L10n) -> some View {
        let allSessions = store.currentSessions(for: bot)
        let query = sessionSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let sessions = query.isEmpty ? allSessions : allSessions.filter {
            $0.title.lowercased().contains(query) || ($0.preview?.lowercased().contains(query) ?? false)
        }
        let isSyncing = store.syncingBotIds.contains(bot.id)

        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if account?.authMode == .dashboard {
                    Button {
                        NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: bot.id)
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "gearshape")
                                .font(.system(size: 12.5))
                            Text(l.t("网关配置", "Gateway Settings"))
                                .font(.system(size: 12.5, weight: .medium))
                        }
                        .foregroundStyle(HermesTheme.ink)
                        .frame(maxWidth: .infinity)
                        .frame(height: 32)
                        .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(HermesTheme.line, lineWidth: 0.5))
                        .shadow(color: .black.opacity(0.03), radius: 2, y: 1)
                    }
                    .buttonStyle(.plain)
                }

                // Sessions section
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text(l.t("会话 (\(allSessions.count))", "Sessions (\(allSessions.count))"))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HermesTheme.inkSecondary)
                        if isSyncing {
                            ProgressView().controlSize(.mini).scaleEffect(0.72)
                        }
                        Spacer()

                        Button {
                            Task { await store.refreshSessions(for: bot, refreshActiveMessages: true) }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 11.5))
                                .foregroundStyle(HermesTheme.inkMuted)
                        }
                        .buttonStyle(.plain)
                        .disabled(isSyncing)
                        .help(l.t("刷新会话", "Refresh sessions"))

                        Button {
                            store.createNewSession(for: bot.id)
                            NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 12))
                                .foregroundStyle(HermesTheme.inkMuted)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.sessionCreationBlockedReason(for: bot.id) != nil)
                        .help(store.sessionCreationBlockedReason(for: bot.id) ?? l.t("新建会话", "New session"))
                    }

                    if allSessions.count > 4 {
                        HStack(spacing: 6) {
                            Image(systemName: "magnifyingglass")
                                .font(.system(size: 11))
                                .foregroundStyle(HermesTheme.inkMuted)
                            TextField(l.t("筛选会话…", "Filter sessions…"), text: $sessionSearch)
                                .textFieldStyle(.plain)
                                .font(.system(size: 12))
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(HermesTheme.hover, in: RoundedRectangle(cornerRadius: 7))
                    }

                    if sessions.isEmpty {
                        Text(isSyncing ? l.t("正在同步会话…", "Syncing sessions…") : l.t("暂无历史会话", "No sessions yet"))
                            .font(.system(size: 12))
                            .foregroundStyle(HermesTheme.inkMuted)
                            .padding(.vertical, 8)
                    } else {
                        VStack(spacing: 3) {
                            ForEach(sessions) { session in
                                let isActive = bot.activeSessionId == session.id
                                SessionListCard(session: session, isActive: isActive, l10n: l)
                                    .onTapGesture {
                                        Task { await store.selectSession(botId: bot.id, sessionId: session.id) }
                                    }
                                    .contextMenu {
                                        Button(session.pinned ? l.t("取消置顶", "Unpin") : l.t("置顶", "Pin")) {
                                            Task {
                                                try? await store.togglePinSession(botId: bot.id, sessionId: session.id)
                                            }
                                        }
                                        Button(l.t("重命名…", "Rename…")) {
                                            renameDraft = session.title
                                            renamingSession = session
                                        }
                                        Divider()
                                        Button(l.t("删除会话", "Delete"), role: .destructive) {
                                            Task { await store.deleteSession(botId: bot.id, sessionId: session.id) }
                                        }
                                    }
                            }
                        }
                    }
                }

                // Quick manage shortcuts (mirrors ManageBot collapsible sections in InfoPanel.tsx:246-257)
                if account?.authMode == .dashboard {
                    Rectangle().fill(HermesTheme.line).frame(height: 0.5)
                    VStack(spacing: 2) {
                        manageQuickRow(l.t("工作区文件", "Workspace"), icon: "folder", tab: .workspace)
                        manageQuickRow(l.t("定时任务", "Scheduled Jobs"), icon: "clock", tab: .cron)
                        manageQuickRow(l.t("记忆与人格", "Memory & Persona"), icon: "brain", tab: .memory)
                        manageQuickRow(l.t("Skills", "Skills"), icon: "wand.and.stars", tab: .skills)
                        manageQuickRow(l.t("工具集与 MCP", "Toolsets & MCP"), icon: "wrench.and.screwdriver", tab: .toolsets)
                    }
                }
            }
            .padding(14)
        }
    }

    @ViewBuilder
    private func manageQuickRow(_ title: String, icon: String, tab: GatewayConfigTab) -> some View {
        Button {
            NotificationCenter.default.post(
                name: .hermesOpenGatewayConfig,
                object: GatewayConfigLaunchPayload(botId: bot.id, tab: tab)
            )
        } label: {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12))
                    .foregroundStyle(HermesTheme.inkMuted)
                    .frame(width: 16)
                Text(title)
                    .font(.system(size: 12.5))
                    .foregroundStyle(HermesTheme.ink)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(HermesTheme.inkFaint)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func infoRow(label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 12))
                .foregroundStyle(HermesTheme.inkMuted)
            Spacer()
            Text(value)
                .font(.system(size: 12))
                .foregroundStyle(HermesTheme.ink)
                .lineLimit(1)
        }
    }
}

private struct SessionListCard: View {
    let session: SessionSummary
    let isActive: Bool
    let l10n: L10n
    @State private var isHovered = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
                if session.isCanonicalBotChat {
                    Text(l10n.t("主对话", "Main"))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(HermesTheme.accent600)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(HermesTheme.accentSoft, in: RoundedRectangle(cornerRadius: 4))
                } else if session.pinned {
                    Image(systemName: "pin.fill")
                        .font(.system(size: 9.5))
                        .foregroundStyle(HermesTheme.inkMuted)
                }
                Text(displayTitle)
                    .font(.system(size: 12.5, weight: isActive ? .semibold : .regular))
                    .foregroundStyle(HermesTheme.ink)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(RelativeTimeFormatter.short(session.updatedAt, l10n: l10n))
                    .font(.system(size: 10.5))
                    .foregroundStyle(HermesTheme.inkFaint)
            }

            if let preview = session.preview, !preview.isEmpty {
                Text(preview)
                    .font(.system(size: 11.5))
                    .foregroundStyle(HermesTheme.inkMuted)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            isActive ? HermesTheme.active : (isHovered ? HermesTheme.hover : Color.clear),
            in: RoundedRectangle(cornerRadius: 8)
        )
        .contentShape(Rectangle())
        .onHover { isHovered = $0 }
    }

    private var displayTitle: String {
        if session.isCanonicalBotChat {
            return "Bot Chat"
        }
        let trimmed = session.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? l10n.t("未命名对话", "Untitled Chat") : trimmed
    }
}
