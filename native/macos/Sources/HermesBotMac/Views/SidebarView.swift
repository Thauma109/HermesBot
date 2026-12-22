import HermesCore
import SwiftUI

public struct SidebarView: View {
    @Bindable var store: WorkspaceStore
    @Binding var showConnectSheet: Bool
    @Binding var showCreateGroupSheet: Bool
    @Binding var avatarEditorBot: BotProfile?
    @State private var searchQuery = ""

    private var filteredBots: [BotProfile] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return store.bots }
        return store.bots.filter {
            $0.title.lowercased().contains(q) ||
            $0.groupName.lowercased().contains(q) ||
            ($0.model?.lowercased().contains(q) ?? false) ||
            ($0.lastPreview?.lowercased().contains(q) ?? false)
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

    private var hasDashboardAccount: Bool {
        store.accounts.contains(where: { $0.authMode == .dashboard && $0.signedIn })
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            // Refined search field
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                TextField(l.t("搜索 Bot 或消息预览…", "Search bots…"), text: $searchQuery)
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
            .background(Color.primary.opacity(0.055))
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
            )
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
                List(selection: Binding<String?>(
                    get: { store.selectedGroupRoomId.map { "group::\($0)" } ?? store.selectedBotId.map { "bot::\($0)" } },
                    set: { newTag in
                        guard let newTag else { return }
                        if newTag.hasPrefix("group::") {
                            store.selectGroupRoom(String(newTag.dropFirst(7)))
                        } else if newTag.hasPrefix("bot::") {
                            store.selectBot(String(newTag.dropFirst(5)))
                        }
                    }
                )) {
                    if !store.groupRooms.isEmpty || hasDashboardAccount {
                        Section {
                            ForEach(store.groupRooms) { room in
                                HStack(spacing: 9) {
                                    Image(systemName: "person.3.fill")
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(Color.accentColor)
                                        .frame(width: 30, height: 30)
                                        .background(Color.accentColor.opacity(0.12))
                                        .clipShape(RoundedRectangle(cornerRadius: 8))
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(room.name)
                                            .font(.system(size: 12.5, weight: .medium))
                                            .lineLimit(1)
                                        Text(l.t("\(room.members.count) 位成员", "\(room.members.count) members"))
                                            .font(.system(size: 11))
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                }
                                .padding(.vertical, 2)
                                .tag("group::\(room.id)")
                            }
                            Button {
                                showCreateGroupSheet = true
                            } label: {
                                Label(l.t("新建群聊…", "New Group Chat…"), systemImage: "plus.bubble")
                                    .font(.system(size: 12))
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(.secondary)
                        } header: {
                            Text(l.t("多 Bot 群聊", "Group Chats"))
                        }
                    }

                    ForEach(groupedBots, id: \.group) { section in
                        Section(section.group) {
                            ForEach(section.items) { bot in
                                let acc = store.account(for: bot)
                                let isDisconnected = acc?.signedIn == false || acc?.authExpired == true
                                BotSidebarRow(
                                    bot: bot,
                                    faceState: store.faceState(for: bot),
                                    isStreaming: store.streamingBotIds.contains(bot.id),
                                    isSyncing: store.syncingBotIds.contains(bot.id),
                                    isDisconnected: isDisconnected,
                                    hasPendingApproval: !(store.approvalsByBot[bot.id]?.isEmpty ?? true),
                                    l10n: l
                                )
                                .tag("bot::\(bot.id)")
                                .contextMenu {
                                    Button(l.t("新建对话", "New Chat")) {
                                        store.selectBot(bot.id)
                                        store.createNewSession(for: bot.id)
                                    }
                                    Button(l.t("返回主对话 (Bot Chat)", "Return to Main Chat")) {
                                        store.selectBot(bot.id)
                                        Task { await store.openMainChat(for: bot.id) }
                                    }
                                    Button(l.t("更换造型与配色…", "Customize Avatar…")) {
                                        avatarEditorBot = bot
                                    }
                                    if acc?.authMode == .dashboard {
                                        Divider()
                                        Button(l.t("网关配置…", "Gateway Configuration…")) {
                                            NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: bot.id)
                                        }
                                        Button(l.t("同步此网关会话", "Sync Gateway Sessions")) {
                                            Task { try? await store.syncDashboardProfiles(accountId: bot.accountId) }
                                        }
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
            HStack(spacing: 10) {
                Button {
                    showConnectSheet = true
                } label: {
                    Label(l.t("接入网关", "Connect"), systemImage: "plus")
                        .font(.system(size: 12, weight: .medium))
                }
                .buttonStyle(.borderless)
                .help(l.t("接入新的 Hermes 网关 (⌘⇧G)", "Connect a Hermes Gateway (⌘⇧G)"))

                Spacer()

                if hasDashboardAccount {
                    Button {
                        NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: store.selectedBot?.id)
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 12.5))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.borderless)
                    .help(l.t("网关配置 (⌘⇧,)", "Gateway Configuration (⌘⇧,)"))
                }

                Button {
                    Task {
                        for acc in store.accounts where acc.authMode == .dashboard && acc.signedIn {
                            try? await store.syncDashboardProfiles(accountId: acc.id)
                        }
                        await store.syncActiveConversation()
                    }
                } label: {
                    if store.isSyncingGateways {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                }
                .buttonStyle(.borderless)
                .disabled(store.isSyncingGateways)
                .help(l.t("同步全部网关与当前会话 (⌘R)", "Sync all gateways & active chat (⌘R)"))

                SettingsLink {
                    Image(systemName: "gearshape")
                        .font(.system(size: 13))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.borderless)
                .help(l.t("应用偏好设置 (⌘,)", "Preferences (⌘,)"))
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
    let isSyncing: Bool
    let isDisconnected: Bool
    let hasPendingApproval: Bool
    let l10n: L10n

    var body: some View {
        HStack(spacing: 10) {
            ZStack(alignment: .bottomTrailing) {
                HermesFaceView(
                    avatar: bot.avatar,
                    state: faceState,
                    size: 34,
                    animated: true,
                    followCursor: true
                )
                .opacity(isDisconnected ? 0.55 : 1.0)

                Circle()
                    .fill(statusDotColor)
                    .frame(width: 8, height: 8)
                    .overlay(Circle().stroke(Color(nsColor: .windowBackgroundColor), lineWidth: 1.5))
                    .offset(x: 1, y: 1)
            }

            VStack(alignment: .leading, spacing: 2.5) {
                HStack(spacing: 4) {
                    Text(bot.title)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if hasPendingApproval {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(Color.orange)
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
                    } else if let activityAt = bot.lastActivityAt {
                        Text(RelativeTimeFormatter.short(activityAt, l10n: l10n))
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                }
                HStack(spacing: 4) {
                    if isDisconnected {
                        Text(l10n.t("登录已失效", "Auth expired"))
                            .font(.system(size: 11))
                            .foregroundStyle(Color.orange)
                            .lineLimit(1)
                    } else {
                        Text(previewText)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    if isSyncing && !isStreaming {
                        Spacer(minLength: 2)
                        ProgressView()
                            .controlSize(.mini)
                            .scaleEffect(0.65)
                    }
                }
            }
        }
        .padding(.vertical, 3.5)
    }

    private var statusDotColor: Color {
        if hasPendingApproval { return .orange }
        if isDisconnected { return .gray }
        if isStreaming { return .accentColor }
        return .green
    }

    private var previewText: String {
        if let p = bot.lastPreview?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            return p
        }
        if let m = bot.model, !m.isEmpty {
            return m
        }
        return bot.profileName
    }
}

enum RelativeTimeFormatter {
    static func short(_ date: Date, l10n: L10n) -> String {
        let now = Date()
        let delta = now.timeIntervalSince(date)
        if delta < 60 && delta >= -30 {
            return l10n.t("刚刚", "Now")
        }
        let cal = Calendar.current
        if cal.isDateInToday(date) {
            return date.formatted(date: .omitted, time: .shortened)
        }
        if cal.isDateInYesterday(date) {
            return l10n.t("昨天", "Yesterday")
        }
        if cal.component(.year, from: date) == cal.component(.year, from: now) {
            let df = DateFormatter()
            df.dateFormat = l10n.isChinese ? "M/d" : "MMM d"
            return df.string(from: date)
        }
        let df = DateFormatter()
        df.dateFormat = "yy/M/d"
        return df.string(from: date)
    }

    static func dayDivider(_ date: Date, l10n: L10n) -> String {
        let cal = Calendar.current
        if cal.isDateInToday(date) {
            return l10n.t("今天", "Today")
        }
        if cal.isDateInYesterday(date) {
            return l10n.t("昨天", "Yesterday")
        }
        let df = DateFormatter()
        if cal.component(.year, from: date) == cal.component(.year, from: Date()) {
            df.dateFormat = l10n.isChinese ? "M月d日 EEEE" : "EEE, MMM d"
        } else {
            df.dateFormat = l10n.isChinese ? "yyyy年M月d日" : "MMM d, yyyy"
        }
        return df.string(from: date)
    }
}
