import AppKit
import HermesCore
import SwiftUI

public struct InspectorView: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    @Binding var avatarEditorBot: BotProfile?
    @State private var selectedTab: InspectorTab = .sessions
    @State private var renamingSession: SessionSummary?
    @State private var renameDraft: String = ""

    private enum InspectorTab: String, CaseIterable, Identifiable {
        case sessions
        case progress
        var id: String { rawValue }
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            Picker("", selection: $selectedTab) {
                Text(l.t("会话", "Sessions")).tag(InspectorTab.sessions)
                Text(l.t("进度与详情", "Progress")).tag(InspectorTab.progress)
            }
            .pickerStyle(.segmented)
            .padding(10)

            Divider()

            switch selectedTab {
            case .sessions:
                sessionsTab(l: l)
            case .progress:
                progressTab(l: l)
            }
        }
        .inspectorColumnWidth(min: 245, ideal: 285, max: 360)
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
    private func sessionsTab(l: L10n) -> some View {
        let sessions = store.currentSessions(for: bot)
        let isSyncing = store.syncingBotIds.contains(bot.id)
        let activeSession = sessions.first(where: { $0.id == bot.activeSessionId })

        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Text(l.t("历史会话 (\(sessions.count))", "Sessions (\(sessions.count))"))
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.secondary)
                if isSyncing {
                    ProgressView().controlSize(.mini).scaleEffect(0.75)
                }
                Spacer()
                if activeSession?.isCanonicalBotChat != true,
                   sessions.contains(where: \.isCanonicalBotChat) {
                    Button {
                        Task { await store.openMainChat(for: bot.id) }
                    } label: {
                        Image(systemName: "house")
                            .font(.system(size: 11.5))
                    }
                    .buttonStyle(.borderless)
                    .help(l.t("返回主对话 (Bot Chat)", "Return to main Bot Chat"))
                }

                Button {
                    Task { await store.refreshSessions(for: bot, refreshActiveMessages: true) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11.5))
                }
                .buttonStyle(.borderless)
                .disabled(isSyncing)
                .help(l.t("刷新会话与当前历史", "Refresh sessions & active chat"))

                Button {
                    store.createNewSession(for: bot.id)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 12))
                }
                .buttonStyle(.borderless)
                .disabled(store.sessionCreationBlockedReason(for: bot.id) != nil)
                .help(store.sessionCreationBlockedReason(for: bot.id) ?? l.t("新建对话 (⌘N)", "New session (⌘N)"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Divider()

            if sessions.isEmpty {
                VStack(spacing: 8) {
                    Spacer()
                    if isSyncing {
                        ProgressView().controlSize(.small)
                        Text(l.t("正在同步会话列表…", "Syncing sessions…"))
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    } else {
                        Image(systemName: "bubble.left.and.bubble.right")
                            .font(.system(size: 24))
                            .foregroundStyle(.tertiary)
                        Text(l.t("暂无历史会话", "No sessions yet"))
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                }
                .frame(maxWidth: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 4) {
                        ForEach(sessions) { session in
                            let isActive = bot.activeSessionId == session.id
                            SessionRowCard(session: session, isActive: isActive, l10n: l)
                                .onTapGesture {
                                    Task { await store.selectSession(botId: bot.id, sessionId: session.id) }
                                }
                                .contextMenu {
                                    Button(session.pinned ? l.t("取消置顶", "Unpin Session") : l.t("置顶会话", "Pin Session")) {
                                        Task {
                                            do {
                                                try await store.togglePinSession(botId: bot.id, sessionId: session.id)
                                            } catch {
                                                store.bannerError = error.localizedDescription
                                            }
                                        }
                                    }
                                    Button(l.t("重命名会话…", "Rename Session…")) {
                                        renameDraft = session.title
                                        renamingSession = session
                                    }
                                    Divider()
                                    Button(l.t("删除会话", "Delete Session"), role: .destructive) {
                                        Task { await store.deleteSession(botId: bot.id, sessionId: session.id) }
                                    }
                                }
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 8)
                }
            }
        }
    }

    @ViewBuilder
    private func progressTab(l: L10n) -> some View {
        let tools = store.liveToolsByBot[bot.id] ?? []
        let details = store.sessionDetailsByBot[bot.id]
        let account = store.account(for: bot)

        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Bot card
                HStack(spacing: 10) {
                    HermesFaceView(
                        avatar: bot.avatar,
                        state: store.faceState(for: bot),
                        size: 40,
                        animated: true,
                        followCursor: false
                    )
                    VStack(alignment: .leading, spacing: 2) {
                        Text(bot.title)
                            .font(.system(size: 13.5, weight: .semibold))
                        Text(bot.model ?? account?.model ?? "hermes-agent")
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button(l.t("造型", "Style")) {
                        avatarEditorBot = bot
                    }
                    .controlSize(.small)
                }
                .padding(10)
                .background(Color.primary.opacity(0.04))
                .clipShape(RoundedRectangle(cornerRadius: 10))

                // Context Usage
                if let usage = details?.usage, usage.limit > 0 {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(l.t("上下文占用", "Context Window"))
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text("\(usage.used) / \(usage.limit)")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(.secondary)
                        }
                        ProgressView(value: usage.ratio)
                    }
                }

                // Tool calls list
                VStack(alignment: .leading, spacing: 8) {
                    Text(l.t("工具执行进度", "Tool Progress"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.secondary)

                    if tools.isEmpty {
                        Text(l.t("当前轮次没有工具调用。", "No active tool calls in this turn."))
                            .font(.system(size: 12))
                            .foregroundStyle(.tertiary)
                    } else {
                        ForEach(tools) { tool in
                            HStack(alignment: .top, spacing: 8) {
                                Group {
                                    switch tool.status {
                                    case .running:
                                        ProgressView().controlSize(.mini)
                                    case .completed:
                                        Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.green)
                                    case .errored:
                                        Image(systemName: "xmark.circle.fill").foregroundStyle(Color.red)
                                    case .unknown:
                                        Image(systemName: "wrench").foregroundStyle(Color.secondary)
                                    }
                                }
                                .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(tool.name)
                                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                                    if let summary = tool.summary, !summary.isEmpty {
                                        Text(summary)
                                            .font(.system(size: 11))
                                            .foregroundStyle(.secondary)
                                            .lineLimit(3)
                                    }
                                }
                            }
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.primary.opacity(0.04))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }

                // Native Gateway Config sheet + optional Dashboard web link
                if let account, account.authMode == .dashboard {
                    Divider()
                    VStack(alignment: .leading, spacing: 8) {
                        Text(l.t("高级网关配置", "Advanced Gateway Settings"))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                        Button {
                            NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: bot.id)
                        } label: {
                            Label(l.t("打开原生网关配置", "Open Gateway Configuration"), systemImage: "slider.horizontal.3")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)

                        if let url = HermesValidation.safeExternalHTTPURL(account.baseURL) {
                            Button {
                                NSWorkspace.shared.open(url)
                            } label: {
                                Label(l.t("在浏览器中打开 Dashboard", "Open Dashboard in Browser"), systemImage: "safari")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                }
            }
            .padding(12)
        }
    }
}

private struct SessionRowCard: View {
    let session: SessionSummary
    let isActive: Bool
    let l10n: L10n
    @State private var isHovered = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                if session.pinned {
                    Image(systemName: "pin.fill")
                        .font(.system(size: 9.5))
                        .foregroundStyle(Color.accentColor)
                } else if session.isCanonicalBotChat {
                    Image(systemName: "bubble.left.and.text.bubble.right.fill")
                        .font(.system(size: 10))
                        .foregroundStyle(isActive ? Color.accentColor : Color.secondary)
                } else if session.isDraft {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 10))
                        .foregroundStyle(Color.accentColor)
                }
                Text(displayTitle)
                    .font(.system(size: 12.5, weight: isActive ? .semibold : .medium))
                    .foregroundStyle(isActive ? Color.primary : Color.primary.opacity(0.9))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(RelativeTimeFormatter.short(session.updatedAt, l10n: l10n))
                    .font(.system(size: 10))
                    .foregroundStyle(.tertiary)
            }

            if let preview = session.preview, !preview.isEmpty {
                Text(preview)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            } else if let count = session.messageCount, count > 0 {
                Text(l10n.t("\(count) 条消息", "\(count) messages"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(isActive ? Color.accentColor.opacity(0.13) : (isHovered ? Color.primary.opacity(0.05) : Color.clear))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(isActive ? Color.accentColor.opacity(0.32) : Color.clear, lineWidth: 1)
        )
        .contentShape(Rectangle())
        .onHover { hovering in
            isHovered = hovering
        }
    }

    private var displayTitle: String {
        if session.isCanonicalBotChat {
            return l10n.t("主对话 · Bot Chat", "Main Chat · Bot Chat")
        }
        return session.title
    }
}
