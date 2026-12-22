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
        .inspectorColumnWidth(min: 240, ideal: 280, max: 360)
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
        VStack(spacing: 0) {
            HStack {
                Text(l.t("历史会话 (\(sessions.count))", "Sessions (\(sessions.count))"))
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    Task { await store.refreshSessions(for: bot) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11.5))
                }
                .buttonStyle(.borderless)
                .help(l.t("刷新会话", "Refresh sessions"))

                Button {
                    store.createNewSession(for: bot.id)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 12))
                }
                .buttonStyle(.borderless)
                .disabled(store.sessionCreationBlockedReason(for: bot.id) != nil)
                .help(store.sessionCreationBlockedReason(for: bot.id) ?? l.t("新建对话", "New session"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            if sessions.isEmpty {
                VStack(spacing: 8) {
                    Spacer()
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 24))
                        .foregroundStyle(.tertiary)
                    Text(l.t("暂无历史会话", "No sessions yet"))
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                .frame(maxWidth: .infinity)
            } else {
                List {
                    ForEach(sessions) { session in
                        let isActive = bot.activeSessionId == session.id
                        HStack(spacing: 6) {
                            Circle()
                                .fill(isActive ? Color.accentColor : Color.clear)
                                .frame(width: 6, height: 6)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(session.title)
                                    .font(.system(size: 12.5, weight: isActive ? .semibold : .regular))
                                    .lineLimit(1)
                                Text(session.updatedAt.formatted(date: .abbreviated, time: .shortened))
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            Task { await store.selectSession(botId: bot.id, sessionId: session.id) }
                        }
                        .contextMenu {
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
                .listStyle(.inset)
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
                                        Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                                    case .errored:
                                        Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
                                    case .unknown:
                                        Image(systemName: "wrench").foregroundStyle(.secondary)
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
                    VStack(alignment: .leading, spacing: 6) {
                        Text(l.t("高级网关配置", "Advanced Gateway Settings"))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                        Text(l.t("在原生界面直接管理模型、别名、供应商凭据、自定义端点、OAuth 与配额。", "Manage models, aliases, provider credentials, custom endpoints, OAuth, and quotas natively."))
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                        HStack(spacing: 8) {
                            Button {
                                NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: bot.id)
                            } label: {
                                Label(l.t("打开网关配置", "Gateway Config"), systemImage: "slider.horizontal.3")
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)

                            if let webURL = HermesValidation.safeExternalHTTPURL(account.baseURL) {
                                Button {
                                    NSWorkspace.shared.open(webURL)
                                } label: {
                                    Label(l.t("网页版", "Web"), systemImage: "arrow.up.right.square")
                                }
                                .controlSize(.small)
                            }
                        }
                    }
                }
            }
            .padding(12)
        }
    }
}
