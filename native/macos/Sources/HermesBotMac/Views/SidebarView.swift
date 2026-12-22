import HermesCore
import SwiftUI

/// 1:1 native macOS replica of Electron `Sidebar.tsx`, `BotList.tsx`, and `BotListItem.tsx`:
/// - Floating 36px circular Search & Create buttons with hover/press/pointer cursor
/// - Pinned Leader Hero Tile (`min-h-[92px]`, centered big animated face)
/// - Hover-revealed `···` circular action button on every bot row
/// - `bg-raised` selected state, `ink 5%` hover state, compact `88px` icon rail
/// - Signature bottom floating `设置` capsule
public struct SidebarView: View {
    @Bindable var store: WorkspaceStore
    let collapsed: Bool
    @Binding var showConnectSheet: Bool
    @Binding var showCreateGroupSheet: Bool
    @Binding var showCommandPalette: Bool
    @Binding var showSettingsSheet: Bool
    @Binding var avatarEditorBot: BotProfile?

    @State private var collapsedGroups: Set<String> = []

    private var pinnedLeader: BotProfile? { store.pinnedLeaderBot }

    private var groupedBots: [(group: String, items: [BotProfile])] {
        let leaderId = pinnedLeader?.id
        var order: [String] = []
        var map: [String: [BotProfile]] = [:]
        for bot in store.bots where bot.id != leaderId {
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
        if collapsed {
            collapsedRail(l: l)
        } else {
            expandedSidebar(l: l)
        }
    }

    // MARK: - Expanded Sidebar (Sidebar.tsx:340-378)

    @ViewBuilder
    private func expandedSidebar(l: L10n) -> some View {
        VStack(spacing: 0) {
            // Draggable header (h-[54px], pl-[78px] for traffic lights, floating 36px Search + Create pills)
            ZStack {
                WindowDragArea()
                HStack(spacing: 6) {
                    Spacer()
                    HermesRoundFloatingIconButton(
                        systemName: "magnifyingglass",
                        help: l.t("搜索 (⌘K)", "Search (⌘K)")
                    ) {
                        showCommandPalette = true
                    }
                    createMenuButton(l: l, style: .roundFloating)
                }
                .padding(.leading, 78)
                .padding(.trailing, 12)
            }
            .frame(height: HermesTheme.headerHeight)

            if store.bots.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    HermesFaceView(
                        avatar: BotAvatarConfig(shape: "squircle", color: "violet", eyes: .auto),
                        state: .idle,
                        size: 52
                    )
                    Text(l.t("尚未接入 Hermes 网关", "No Hermes Gateway Connected"))
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(HermesTheme.ink)
                    Text(l.t("接入 Dashboard 自动同步全部 Bot", "Connect Dashboard to sync all bots"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(HermesTheme.inkMuted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 16)
                    HermesSurfaceButton(variant: .primary, height: 32) {
                        showConnectSheet = true
                    } label: {
                        Text(l.t("连接 Hermes", "Connect Hermes"))
                            .font(.system(size: 12.5, weight: .medium))
                    }
                    Spacer()
                }
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        // Pinned Leader Hero Tile (mirrors BotListItem.tsx `isPinnedTile`)
                        if let leader = pinnedLeader {
                            let isSelected = store.selectedGroupRoomId == nil && store.selectedBotId == leader.id
                            let acc = store.account(for: leader)
                            let isDisconnected = acc?.signedIn == false || acc?.authExpired == true
                            PinnedBotHeroTile(
                                bot: leader,
                                faceState: store.faceState(for: leader),
                                isSelected: isSelected,
                                isStreaming: store.streamingBotIds.contains(leader.id),
                                isDisconnected: isDisconnected,
                                hasPendingApproval: !(store.approvalsByBot[leader.id]?.isEmpty ?? true),
                                l10n: l,
                                onSelect: {
                                    store.selectBot(leader.id)
                                    NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
                                },
                                menuContent: {
                                    botMenuItems(bot: leader, acc: acc, l: l)
                                }
                            )
                            .padding(.bottom, 8)
                        }

                        // Group chats section
                        if !store.groupRooms.isEmpty {
                            SidebarSectionHeader(
                                title: l.t("群聊", "Group Chats"),
                                count: store.groupRooms.count,
                                isCollapsed: collapsedGroups.contains("__groups__")
                            ) {
                                toggleGroup("__groups__")
                            }
                            if !collapsedGroups.contains("__groups__") {
                                ForEach(store.groupRooms) { room in
                                    let isSelected = store.selectedGroupRoomId == room.id
                                    SidebarGroupRow(room: room, isSelected: isSelected, l10n: l) {
                                        store.selectGroupRoom(room.id)
                                    }
                                }
                            }
                            Spacer().frame(height: 8)
                        }

                        // Bot groups
                        ForEach(groupedBots, id: \.group) { section in
                            let showHeader = groupedBots.count > 1 || !store.groupRooms.isEmpty || pinnedLeader != nil
                            if showHeader {
                                SidebarSectionHeader(
                                    title: section.group,
                                    count: section.items.count,
                                    isCollapsed: collapsedGroups.contains(section.group)
                                ) {
                                    toggleGroup(section.group)
                                }
                            }

                            if !collapsedGroups.contains(section.group) {
                                ForEach(section.items) { bot in
                                    let isSelected = store.selectedGroupRoomId == nil && store.selectedBotId == bot.id
                                    let acc = store.account(for: bot)
                                    let isDisconnected = acc?.signedIn == false || acc?.authExpired == true
                                    BotListItemRow(
                                        bot: bot,
                                        faceState: store.faceState(for: bot),
                                        isSelected: isSelected,
                                        isStreaming: store.streamingBotIds.contains(bot.id),
                                        activityText: store.activityTextByBot[bot.id],
                                        isDisconnected: isDisconnected,
                                        hasPendingApproval: !(store.approvalsByBot[bot.id]?.isEmpty ?? true),
                                        l10n: l,
                                        onSelect: {
                                            store.selectBot(bot.id)
                                            NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
                                        },
                                        menuContent: {
                                            botMenuItems(bot: bot, acc: acc, l: l)
                                        }
                                    )
                                }
                            }
                            Spacer().frame(height: 6)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.top, 6)
                    .padding(.bottom, 8)
                }
            }

            // Bottom footer: Signature floating white capsule Settings button (Sidebar.tsx:360-376)
            HStack(spacing: 8) {
                HermesSurfaceButton(variant: .floatingCapsule, height: 36, fullWidth: true) {
                    showSettingsSheet = true
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "gearshape")
                            .font(.system(size: 13.5))
                            .foregroundStyle(HermesTheme.inkSecondary)
                        Text(l.t("设置", "Settings"))
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(HermesTheme.ink)
                    }
                }
                .help(l.t("设置 (⌘,)", "Settings (⌘,)"))
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 16)
        }
    }

    // MARK: - Compact 88px Icon Rail (Sidebar.tsx:315-338)

    @ViewBuilder
    private func collapsedRail(l: L10n) -> some View {
        VStack(spacing: 0) {
            WindowDragArea().frame(height: 44)

            ScrollView(showsIndicators: false) {
                LazyVStack(spacing: 6) {
                    ForEach(store.sidebarOrderedBots) { bot in
                        let isSelected = store.selectedGroupRoomId == nil && store.selectedBotId == bot.id
                        let acc = store.account(for: bot)
                        let isDisconnected = acc?.signedIn == false || acc?.authExpired == true
                        CollapsedRailBotTile(
                            bot: bot,
                            faceState: store.faceState(for: bot),
                            statusColor: statusColor(for: bot, disconnected: isDisconnected),
                            isSelected: isSelected,
                            isDisconnected: isDisconnected
                        ) {
                            store.selectBot(bot.id)
                            NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
                        }
                        .contextMenu {
                            botMenuItems(bot: bot, acc: acc, l: l)
                        }
                    }
                }
                .padding(.vertical, 6)
            }

            VStack(spacing: 8) {
                createMenuButton(l: l, style: .roundFloating)
                HermesRoundFloatingIconButton(
                    systemName: "gearshape",
                    help: l.t("设置 (⌘,)", "Settings (⌘,)"),
                    active: showSettingsSheet
                ) {
                    showSettingsSheet = true
                }
            }
            .padding(.bottom, 14)
        }
    }

    // MARK: - Menus

    @ViewBuilder
    private func createMenuButton(l: L10n, style: HermesHoverMenuButton<AnyView>.Style) -> some View {
        HermesHoverMenuButton(systemName: "plus", help: l.t("新建 (⌘N)", "New (⌘N)"), style: style) {
            AnyView(Group {
                Button {
                    showConnectSheet = true
                } label: {
                    Label(l.t("接入网关 / 添加 Bot", "Connect Gateway / Add Bot"), systemImage: "plus.circle")
                }

                if hasDashboardAccount {
                    Button {
                        showCreateGroupSheet = true
                    } label: {
                        Label(l.t("新建群聊", "New Group Chat"), systemImage: "person.2")
                    }
                }

                if let selected = store.selectedBot {
                    Button {
                        store.createNewSession(for: selected.id, title: l.t("临时对话", "Temporary Chat"))
                        NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
                    } label: {
                        Label(l.t("临时对话", "Temporary Chat"), systemImage: "square.and.pencil")
                    }
                    .disabled(store.sessionCreationBlockedReason(for: selected.id) != nil)
                }

                if hasDashboardAccount {
                    Divider()
                    Button {
                        NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: store.selectedBot?.id)
                    } label: {
                        Label(l.t("网关配置…", "Gateway Configuration…"), systemImage: "slider.horizontal.3")
                    }
                }
            })
        }
    }

    @ViewBuilder
    private func botMenuItems(bot: BotProfile, acc: AccountRecord?, l: L10n) -> some View {
        let isPinned = store.preferences.pinnedBotId == bot.id
        Button {
            store.togglePinBot(bot.id)
        } label: {
            Label(isPinned ? l.t("取消置顶", "Unpin") : l.t("置顶到侧栏", "Pin to top"), systemImage: isPinned ? "pin.slash" : "pin")
        }

        Button {
            store.selectBot(bot.id)
            store.createNewSession(for: bot.id, title: l.t("临时对话", "Temporary Chat"))
            NotificationCenter.default.post(name: .hermesFocusComposer, object: nil)
        } label: {
            Label(l.t("临时对话", "New Temporary Chat"), systemImage: "square.and.pencil")
        }

        Button {
            store.selectBot(bot.id)
            Task { await store.openMainChat(for: bot.id) }
        } label: {
            Label(l.t("返回主对话 (Bot Chat)", "Return to Main Chat"), systemImage: "bubble.left.and.bubble.right")
        }

        Button {
            avatarEditorBot = bot
        } label: {
            Label(l.t("更改造型与配色…", "Bot appearance…"), systemImage: "paintpalette")
        }

        if acc?.authMode == .dashboard {
            Divider()
            Button {
                NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: bot.id)
            } label: {
                Label(l.t("网关配置…", "Gateway Configuration…"), systemImage: "slider.horizontal.3")
            }
            Button {
                Task { try? await store.syncDashboardProfiles(accountId: bot.accountId) }
            } label: {
                Label(l.t("同步网关 Bot 与会话", "Sync Gateway Bots & Sessions"), systemImage: "arrow.clockwise")
            }
        }
    }

    private func toggleGroup(_ key: String) {
        if collapsedGroups.contains(key) {
            collapsedGroups.remove(key)
        } else {
            collapsedGroups.insert(key)
        }
    }

    private func statusColor(for bot: BotProfile, disconnected: Bool) -> Color {
        if !(store.approvalsByBot[bot.id]?.isEmpty ?? true) { return HermesTheme.statusAttention }
        if disconnected { return HermesTheme.statusOffline }
        if store.streamingBotIds.contains(bot.id) { return HermesTheme.statusBusy }
        return HermesTheme.statusOnline
    }
}

// MARK: - Pinned Hero Leader Tile (matches BotListItem.tsx `isPinnedTile`)

private struct PinnedBotHeroTile<MenuItems: View>: View {
    let bot: BotProfile
    let faceState: BotFaceState
    let isSelected: Bool
    let isStreaming: Bool
    let isDisconnected: Bool
    let hasPendingApproval: Bool
    let l10n: L10n
    let onSelect: () -> Void
    @ViewBuilder let menuContent: () -> MenuItems

    @State private var isHovered = false

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Button(action: onSelect) {
                VStack(spacing: 6) {
                    ZStack(alignment: .bottomTrailing) {
                        HermesFaceView(
                            avatar: bot.avatar,
                            state: faceState,
                            size: 52,
                            animated: true,
                            followCursor: true
                        )
                        .opacity(isDisconnected ? 0.55 : 1.0)
                        Circle()
                            .fill(statusDotColor)
                            .frame(width: 10, height: 10)
                            .overlay(Circle().stroke(isSelected ? HermesTheme.raised : HermesTheme.canvas, lineWidth: 2))
                            .offset(x: 1, y: 1)
                    }

                    Text(bot.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(HermesTheme.ink)
                        .lineLimit(1)

                    if hasPendingApproval && !isDisconnected {
                        Text(l10n.t("待审批", "Approval"))
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(HermesTheme.statusAttentionInk)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(HermesTheme.statusAttention.opacity(0.15), in: RoundedRectangle(cornerRadius: 5))
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, minHeight: 92)
                .background(
                    isSelected ? HermesTheme.raised : (isHovered ? HermesTheme.rowHover : Color.clear),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .animation(.easeOut(duration: 0.14), value: isHovered)
                .contentShape(Rectangle())
            }
            .buttonStyle(HermesPressButtonStyle(pressedScale: 0.97))
            .hermesPointerCursor()

            if isHovered {
                HermesHoverMenuButton(
                    systemName: "ellipsis",
                    help: l10n.t("更多操作", "More actions"),
                    style: .rowAction,
                    menuContent: menuContent
                )
                .padding(6)
                .transition(.opacity)
            }
        }
        .onHover { isHovered = $0 }
        .contextMenu { menuContent() }
    }

    private var statusDotColor: Color {
        if hasPendingApproval { return HermesTheme.statusAttention }
        if isDisconnected { return HermesTheme.statusOffline }
        if isStreaming { return HermesTheme.statusBusy }
        return HermesTheme.statusOnline
    }
}

// MARK: - Collapsed 88px Rail Tile

private struct CollapsedRailBotTile: View {
    let bot: BotProfile
    let faceState: BotFaceState
    let statusColor: Color
    let isSelected: Bool
    let isDisconnected: Bool
    let onSelect: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: onSelect) {
            ZStack(alignment: .bottomTrailing) {
                HermesFaceView(
                    avatar: bot.avatar,
                    state: faceState,
                    size: 36,
                    animated: true,
                    followCursor: false
                )
                .opacity(isDisconnected ? 0.55 : 1.0)
                Circle()
                    .fill(statusColor)
                    .frame(width: 9, height: 9)
                    .overlay(Circle().stroke(isSelected ? HermesTheme.raised : HermesTheme.canvas, lineWidth: 1.5))
                    .offset(x: 1, y: 1)
            }
            .frame(width: 48, height: 48)
            .background(
                isSelected ? HermesTheme.raised : (isHovered ? HermesTheme.rowHover : Color.clear),
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
            .animation(.easeOut(duration: 0.12), value: isHovered)
        }
        .buttonStyle(HermesPressButtonStyle(pressedScale: 0.94))
        .onHover { isHovered = $0 }
        .hermesPointerCursor()
        .help(bot.title)
    }
}

// MARK: - Section Header, Group Row & Bot Row

private struct SidebarSectionHeader: View {
    let title: String
    let count: Int
    let isCollapsed: Bool
    let onToggle: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 4) {
                Text(title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(isHovered ? HermesTheme.inkSecondary : HermesTheme.inkMuted)
                    .lineLimit(1)
                Spacer()
                if isCollapsed && count > 0 {
                    Text("\(count)")
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(HermesTheme.inkMuted.opacity(0.75))
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(HermesTheme.inkMuted)
                    .rotationEffect(.degrees(isCollapsed ? 0 : 90))
                    .opacity(isCollapsed ? 0.7 : (isHovered ? 0.85 : 0))
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(isHovered ? HermesTheme.hover : Color.clear, in: RoundedRectangle(cornerRadius: 6))
            .animation(.easeOut(duration: 0.12), value: isHovered)
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .hermesPointerCursor()
    }
}

private struct SidebarGroupRow: View {
    let room: GroupChatRoom
    let isSelected: Bool
    let l10n: L10n
    let onSelect: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: onSelect) {
            HStack(spacing: 10) {
                Image(systemName: "person.2.fill")
                    .font(.system(size: 13.5))
                    .foregroundStyle(HermesTheme.accent600)
                    .frame(width: 36, height: 36)
                    .background(HermesTheme.accentSoft, in: Circle())
                VStack(alignment: .leading, spacing: 1.5) {
                    Text(room.name)
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(HermesTheme.ink)
                        .lineLimit(1)
                    Text(l10n.t("\(room.members.count) 位成员", "\(room.members.count) members"))
                        .font(.system(size: 12))
                        .foregroundStyle(HermesTheme.inkMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
                isSelected ? HermesTheme.raised : (isHovered ? HermesTheme.rowHover : Color.clear),
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
            .animation(.easeOut(duration: 0.14), value: isHovered)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .hermesPointerCursor()
    }
}

private struct BotListItemRow<MenuItems: View>: View {
    let bot: BotProfile
    let faceState: BotFaceState
    let isSelected: Bool
    let isStreaming: Bool
    let activityText: String?
    let isDisconnected: Bool
    let hasPendingApproval: Bool
    let l10n: L10n
    let onSelect: () -> Void
    @ViewBuilder let menuContent: () -> MenuItems

    @State private var isHovered = false

    var body: some View {
        ZStack(alignment: .trailing) {
            Button(action: onSelect) {
                HStack(spacing: 10) {
                    ZStack(alignment: .bottomTrailing) {
                        HermesFaceView(
                            avatar: bot.avatar,
                            state: faceState,
                            size: 36,
                            animated: true,
                            followCursor: true
                        )
                        .opacity(isDisconnected ? 0.55 : 1.0)

                        Circle()
                            .fill(statusDotColor)
                            .frame(width: 9, height: 9)
                            .overlay(Circle().stroke(isSelected ? HermesTheme.raised : HermesTheme.canvas, lineWidth: 1.5))
                            .offset(x: 1, y: 1)
                    }

                    VStack(alignment: .leading, spacing: 1.5) {
                        HStack(spacing: 4) {
                            Text(bot.title)
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(HermesTheme.ink)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            if bot.unreadCount > 0 && !isHovered {
                                Text("\(bot.unreadCount)")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(HermesTheme.accent500, in: Capsule())
                            }
                        }

                        if hasPendingApproval && !isDisconnected {
                            HStack(spacing: 3) {
                                Image(systemName: "shield.lefthalf.filled")
                                    .font(.system(size: 10))
                                Text(l10n.t("待审批", "Approval"))
                                    .font(.system(size: 11, weight: .medium))
                            }
                            .foregroundStyle(HermesTheme.statusAttentionInk)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(HermesTheme.statusAttention.opacity(0.15), in: RoundedRectangle(cornerRadius: 5))
                        } else if isStreaming, let activity = activityText, !activity.isEmpty {
                            Text(activity)
                                .font(.system(size: 12))
                                .foregroundStyle(HermesTheme.inkMuted)
                                .lineLimit(1)
                        } else if isDisconnected {
                            Text(l10n.t("登录已失效", "Auth expired"))
                                .font(.system(size: 12))
                                .foregroundStyle(HermesTheme.statusAttentionInk)
                                .lineLimit(1)
                        } else if let preview = previewLine {
                            Text(preview)
                                .font(.system(size: 12))
                                .foregroundStyle(HermesTheme.inkMuted)
                                .lineLimit(1)
                        }
                    }
                    .padding(.trailing, isHovered ? 24 : 0)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
                .background(
                    isSelected ? HermesTheme.raised : (isHovered ? HermesTheme.rowHover : Color.clear),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .animation(.easeOut(duration: 0.14), value: isHovered)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hermesPointerCursor()

            if isHovered {
                HermesHoverMenuButton(
                    systemName: "ellipsis",
                    help: l10n.t("更多操作", "More actions"),
                    style: .rowAction,
                    menuContent: menuContent
                )
                .padding(.trailing, 6)
                .transition(.opacity)
            }
        }
        .onHover { isHovered = $0 }
        .contextMenu { menuContent() }
    }

    private var statusDotColor: Color {
        if hasPendingApproval { return HermesTheme.statusAttention }
        if isDisconnected { return HermesTheme.statusOffline }
        if isStreaming { return HermesTheme.statusBusy }
        return HermesTheme.statusOnline
    }

    private var previewLine: String? {
        if let p = bot.lastPreview?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            return p
        }
        return bot.model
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
