import HermesCore
import SwiftUI

public struct SidebarView: View {
    @Bindable var store: WorkspaceStore
    @Binding var showConnectSheet: Bool
    @Binding var avatarEditorBot: BotProfile?
    @State private var searchQuery = ""

    private var filteredBots: [BotProfile] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return store.bots }
        return store.bots.filter {
            $0.title.lowercased().contains(q) ||
            $0.groupName.lowercased().contains(q) ||
            ($0.model?.lowercased().contains(q) ?? false)
        }
    }

    private var groupedBots: [(group: String, items: [BotProfile])] {
        var order: [String] = []
        var map: [String: [BotProfile]] = [:]
        for bot in filteredBots {
            if map[bot.groupName] == nil {
                order.append(bot.groupName)
            }
            map[bot.groupName, default: []].append(bot)
        }
        return order.map { ($0, map[$0] ?? []) }
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            // Search field
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                TextField(l.t("搜索 Bot…", "Search bots…"), text: $searchQuery)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(Color.primary.opacity(0.06))
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .padding(.horizontal, 10)
            .padding(.top, 8)
            .padding(.bottom, 6)

            if store.bots.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    HermesFaceView(
                        avatar: BotAvatarConfig(shape: "squircle", color: "violet", eyes: .auto),
                        state: .idle,
                        size: 56
                    )
                    Text(l.t("尚未接入 Hermes 网关", "No Hermes Gateway Connected"))
                        .font(.system(size: 13, weight: .medium))
                    Text(l.t("接入 Dashboard 自动同步全部 Bot，或使用 API Key 接入单节点。", "Connect a Dashboard to sync all bots, or add a single API Key node."))
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 16)
                    Button {
                        showConnectSheet = true
                    } label: {
                        Label(l.t("接入网关", "Connect Gateway"), systemImage: "plus.circle.fill")
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)
                    Spacer()
                }
            } else {
                List(selection: Binding(
                    get: { store.selectedBotId },
                    set: { newId in
                        if let newId { store.selectBot(newId) }
                    }
                )) {
                    ForEach(groupedBots, id: \.group) { section in
                        Section(section.group) {
                            ForEach(section.items) { bot in
                                BotSidebarRow(
                                    bot: bot,
                                    faceState: store.faceState(for: bot),
                                    isStreaming: store.streamingBotIds.contains(bot.id),
                                    hasPendingApproval: !(store.approvalsByBot[bot.id]?.isEmpty ?? true)
                                )
                                .tag(bot.id)
                                .contextMenu {
                                    Button(l.t("新建对话", "New Chat")) {
                                        store.selectBot(bot.id)
                                        store.createNewSession(for: bot.id)
                                    }
                                    Button(l.t("更换造型与配色…", "Customize Avatar…")) {
                                        avatarEditorBot = bot
                                    }
                                    Divider()
                                    Button(l.t("同步网关 Bot 列表", "Sync Gateway Bots")) {
                                        Task { try? await store.syncDashboardProfiles(accountId: bot.accountId) }
                                    }
                                }
                            }
                        }
                    }
                }
                .listStyle(.sidebar)
            }

            Divider()

            // Bottom action bar
            HStack(spacing: 8) {
                Button {
                    showConnectSheet = true
                } label: {
                    Label(l.t("接入网关", "Connect"), systemImage: "plus")
                        .font(.system(size: 12, weight: .medium))
                }
                .buttonStyle(.borderless)

                Spacer()

                if store.isSyncingGateways {
                    ProgressView()
                        .controlSize(.small)
                }

                SettingsLink {
                    Image(systemName: "gearshape")
                        .font(.system(size: 13))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.borderless)
                .help(l.t("设置 (⌘,)", "Settings (⌘,)"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
        }
    }
}

private struct BotSidebarRow: View {
    let bot: BotProfile
    let faceState: BotFaceState
    let isStreaming: Bool
    let hasPendingApproval: Bool

    var body: some View {
        HStack(spacing: 10) {
            HermesFaceView(
                avatar: bot.avatar,
                state: faceState,
                size: 32,
                animated: true,
                followCursor: true
            )

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(bot.title)
                        .font(.system(size: 13, weight: .medium))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if hasPendingApproval {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(.orange)
                    } else if isStreaming {
                        ProgressView()
                            .controlSize(.mini)
                    } else if bot.unreadCount > 0 {
                        Text("\(bot.unreadCount)")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.accentColor)
                            .clipShape(Capsule())
                    }
                }
                Text(bot.lastPreview ?? bot.model ?? bot.profileName)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 3)
    }
}
