import AppKit
import HermesCore
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Group Chat Main Feed View

public struct GroupChatView: View {
    @Bindable var store: WorkspaceStore
    let room: GroupChatRoom
    @Binding var inspectorPresented: Bool

    @State private var draftText = ""
    @State private var pendingAttachments: [AttachmentItem] = []
    @State private var isSending = false

    private var state: GroupChatState? { store.groupStatesByRoom[room.id] }
    private var events: [GroupChatEvent] { store.groupEventsByRoom[room.id] ?? [] }
    private var messageEvents: [GroupChatEvent] { events.filter(\.isMessage) }
    private var driver: GroupChatDriverStatus? { state?.driverStatus }
    private var pendingActions: [GroupChatPendingAction] { driver?.pendingActions ?? [] }

    private func avatarConfig(for memberId: String?) -> BotAvatarConfig {
        guard let memberId,
              let member = room.members.first(where: { $0.id == memberId }),
              let profile = member.profile ?? member.target?.profile,
              let bot = store.bots.first(where: { $0.accountId == room.accountId && $0.profileName == profile }) else {
            return BotAvatarConfig(shape: "blob", color: "cyan", eyes: .auto)
        }
        return bot.avatar
    }

    private func memberState(for memberId: String?) -> BotFaceState {
        guard let memberId,
              let act = driver?.memberActivity.first(where: { $0.memberId == memberId }) else { return .idle }
        switch act.status {
        case "working": return .working
        case "blocked": return .blocked
        case "queued": return .thinking
        default: return .idle
        }
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            // Frameless centered capsule header matching ChatView / Electron PaneHeader
            ZStack {
                WindowDragArea()
                HStack(spacing: 4) {
                    Spacer()
                    if driver?.working == true {
                        Button {
                            Task { await store.stopGroupRoom(roomKey: room.id) }
                        } label: {
                            Image(systemName: "stop.circle")
                                .font(.system(size: 14))
                                .foregroundStyle(HermesTheme.statusError)
                                .frame(width: 30, height: 30)
                        }
                        .buttonStyle(.plain)
                        .help(l.t("停止讨论", "Stop"))
                    }
                    Button {
                        Task { await store.refreshGroupRoom(roomKey: room.id) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.inkSecondary)
                            .frame(width: 30, height: 30)
                    }
                    .buttonStyle(.plain)
                    .help(l.t("刷新", "Refresh"))

                    Button {
                        withAnimation(.easeOut(duration: 0.16)) {
                            inspectorPresented.toggle()
                        }
                    } label: {
                        Image(systemName: "sidebar.right")
                            .font(.system(size: 13.5))
                            .foregroundStyle(HermesTheme.inkSecondary)
                            .frame(width: 30, height: 30)
                    }
                    .buttonStyle(.plain)
                    .help(l.t("群聊详情 (⌘I)", "Group Info (⌘I)"))
                }
                .padding(.trailing, 12)

                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        inspectorPresented.toggle()
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "person.2.fill")
                            .font(.system(size: 12.5))
                            .foregroundStyle(HermesTheme.accent600)
                            .frame(width: 28, height: 28)
                            .background(HermesTheme.accentSoft, in: Circle())
                        VStack(alignment: .leading, spacing: 0) {
                            Text(room.name)
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(HermesTheme.ink)
                                .lineLimit(1)
                            Text(l.t("\(room.members.count) 位成员", "\(room.members.count) members"))
                                .font(.system(size: 10.5))
                                .foregroundStyle(HermesTheme.inkMuted)
                        }
                    }
                    .padding(.leading, 6)
                    .padding(.trailing, 14)
                    .frame(height: 40)
                    .background(HermesTheme.composer, in: Capsule())
                    .overlay(Capsule().stroke(HermesTheme.ring, lineWidth: 0.5))
                    .shadow(color: .black.opacity(0.08), radius: 10, y: 3)
                }
                .buttonStyle(.plain)
            }
            .frame(height: HermesTheme.headerHeight)
            .padding(.top, 4)

            if let error = store.bannerError, !error.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    Text(error).font(.system(size: 12)).lineLimit(2)
                    Spacer()
                    Button { store.bannerError = nil } label: {
                        Image(systemName: "xmark").font(.system(size: 11))
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color.orange.opacity(0.12))
                Divider()
            }

            // Live member activity strip
            if let activities = driver?.memberActivity, !activities.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(activities) { act in
                            let member = room.members.first(where: { $0.id == act.memberId })
                            HStack(spacing: 5) {
                                HermesFaceView(
                                    avatar: avatarConfig(for: act.memberId),
                                    state: memberState(for: act.memberId),
                                    size: 18,
                                    animated: act.status == "working",
                                    followCursor: false
                                )
                                Text(member?.name ?? act.memberId)
                                    .font(.system(size: 11.5, weight: .medium))
                                Text(act.toolName ?? act.status)
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.primary.opacity(0.05))
                            .clipShape(Capsule())
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                }
                Divider()
            }

            // Feed
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        if messageEvents.isEmpty {
                            VStack(spacing: 10) {
                                Image(systemName: "person.3.fill")
                                    .font(.system(size: 30))
                                    .foregroundStyle(.secondary)
                                Text(room.name)
                                    .font(.system(size: 17, weight: .semibold))
                                Text(l.t("在群聊中用 @handle 指定成员，或直接发送让多 Bot 协同讨论。", "Mention @handle to direct a member, or message the whole room."))
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.top, 60)
                        } else {
                            ForEach(messageEvents) { event in
                                groupMessageRow(event, l: l)
                                    .id(event.id)
                            }
                        }

                        // Pending group approvals & retryable tasks
                        ForEach(pendingActions) { action in
                            pendingActionCard(action, l: l)
                        }

                        Color.clear.frame(height: 6).id("group-bottom")
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 16)
                }
                .onChange(of: messageEvents.count) { _, _ in
                    withAnimation(.easeOut(duration: 0.16)) {
                        proxy.scrollTo("group-bottom", anchor: .bottom)
                    }
                }
            }

            Divider()
            groupComposer(l: l)
        }
        .task(id: room.id) {
            await store.refreshGroupRoom(roomKey: room.id)
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: driver?.working == true ? 2_500_000_000 : 8_000_000_000)
                guard !Task.isCancelled else { break }
                await store.refreshGroupRoom(roomKey: room.id)
            }
        }
        .background(HermesTheme.main)
    }

    @ViewBuilder
    private func groupMessageRow(_ event: GroupChatEvent, l: L10n) -> some View {
        let isUser = event.actorKind == "user" || event.kind == "message.user"
        HStack(alignment: .top, spacing: 10) {
            if isUser {
                Spacer(minLength: 64)
            } else {
                HermesFaceView(
                    avatar: avatarConfig(for: event.memberId),
                    state: memberState(for: event.memberId),
                    size: 26,
                    animated: false,
                    followCursor: false
                )
                .padding(.top, 2)
            }

            VStack(alignment: isUser ? .trailing : .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Text(event.author ?? (isUser ? l.t("我", "Me") : "Bot"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                    if let created = event.createdAt {
                        Text(TimelineRailHelper.formatCompactTime(created, chinese: store.preferences.language != .english))
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(.tertiary)
                    }
                }

                if let text = event.text, !text.isEmpty {
                    HermesMarkdownView(text: text, isUserBubble: isUser)
                        .foregroundStyle(isUser ? HermesTheme.bubbleUserInk : HermesTheme.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(isUser ? HermesTheme.bubbleUser : HermesTheme.bubble)
                        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                }

                if !event.attachments.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(event.attachments) { att in
                            Button {
                                downloadGroupAttachment(eventId: event.eventId ?? "", attachment: att)
                            } label: {
                                Label(att.name, systemImage: att.kind == "image" ? "photo" : "doc")
                                    .font(.system(size: 11))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Color.primary.opacity(0.07))
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if !event.tools.isEmpty {
                    HStack(spacing: 5) {
                        ForEach(event.tools.prefix(4)) { tool in
                            Text(tool.name)
                                .font(.system(size: 10.5, design: .monospaced))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.primary.opacity(0.05))
                                .clipShape(Capsule())
                        }
                    }
                }
            }

            if !isUser {
                Spacer(minLength: 48)
            }
        }
    }

    @ViewBuilder
    private func pendingActionCard(_ action: GroupChatPendingAction, l: L10n) -> some View {
        let memberName = room.members.first(where: { $0.id == action.memberId })?.name ?? action.memberId
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Image(systemName: action.kind == "approval" ? "shield.lefthalf.filled" : "arrow.clockwise.circle")
                    .foregroundStyle(.orange)
                Text(action.kind == "approval"
                     ? l.t("\(memberName) 请求审批：\(action.toolName ?? "tool")", "\(memberName) requests approval: \(action.toolName ?? "tool")")
                     : l.t("\(memberName) 的任务可重试", "\(memberName) task can be retried"))
                    .font(.system(size: 12.5, weight: .semibold))
                Spacer()
            }
            if let cmd = action.command, !cmd.isEmpty {
                Text(cmd)
                    .font(.system(size: 11.5, design: .monospaced))
                    .padding(7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.black.opacity(0.06))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            }
            HStack(spacing: 8) {
                if action.kind == "approval" {
                    Button(l.t("允许一次", "Allow Once")) {
                        Task { await store.approveGroupAction(roomKey: room.id, action: action, choice: "once") }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    Button(l.t("拒绝", "Deny"), role: .destructive) {
                        Task { await store.approveGroupAction(roomKey: room.id, action: action, choice: "deny") }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                } else if action.kind == "retry" {
                    Button(l.t("重试该成员任务", "Retry Task")) {
                        Task { await store.retryGroupTask(roomKey: room.id, action: action) }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
            }
        }
        .padding(12)
        .background(Color.orange.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    @ViewBuilder
    private func groupComposer(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if !pendingAttachments.isEmpty {
                HStack(spacing: 6) {
                    ForEach(pendingAttachments) { att in
                        HStack(spacing: 4) {
                            Text(att.name).font(.system(size: 11))
                            Button { pendingAttachments.removeAll { $0.id == att.id } } label: {
                                Image(systemName: "xmark.circle.fill").font(.system(size: 10))
                            }.buttonStyle(.plain)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.primary.opacity(0.07))
                        .clipShape(Capsule())
                    }
                }
            }
            HStack(alignment: .bottom, spacing: 8) {
                Button { pickAttachments() } label: {
                    Image(systemName: "paperclip").frame(width: 28, height: 28)
                }
                .buttonStyle(.borderless)

                TextEditor(text: $draftText)
                    .font(.system(size: 13.5))
                    .scrollContentBackground(.hidden)
                    .frame(minHeight: 34, maxHeight: 110)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 4)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.primary.opacity(0.12), lineWidth: 1))
                    .onKeyPress(.return) {
                        let shiftPressed = NSEvent.modifierFlags.contains(.shift)
                        if store.preferences.sendOnEnter && !shiftPressed {
                            sendDraft()
                            return .handled
                        }
                        return .ignored
                    }

                Button {
                    sendDraft()
                } label: {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.system(size: 22))
                        .foregroundStyle((!draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingAttachments.isEmpty) ? Color.accentColor : Color.secondary.opacity(0.4))
                }
                .buttonStyle(.plain)
                .disabled(isSending || (draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && pendingAttachments.isEmpty))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(.bar)
    }

    private func sendDraft() {
        let text = draftText
        let atts = pendingAttachments
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !atts.isEmpty else { return }
        draftText = ""
        pendingAttachments = []
        isSending = true
        Task {
            await store.sendGroupMessage(roomKey: room.id, rawText: text, attachments: atts)
            isSending = false
        }
    }

    private func pickAttachments() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        guard panel.runModal() == .OK else { return }
        for url in panel.urls {
            guard let data = try? Data(contentsOf: url), data.count <= 14 * 1024 * 1024 else { continue }
            let ut = UTType(filenameExtension: url.pathExtension)
            pendingAttachments.append(AttachmentItem(
                name: HermesValidation.sanitizeDownloadFilename(url.lastPathComponent),
                mimeType: ut?.preferredMIMEType ?? "application/octet-stream",
                isImage: ut?.conforms(to: .image) ?? false,
                localPath: url.path,
                byteSize: data.count,
                base64Data: data.base64EncodedString()
            ))
        }
    }

    private func downloadGroupAttachment(eventId: String, attachment: GroupChatAttachment) {
        guard !eventId.isEmpty else { return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = HermesValidation.sanitizeDownloadFilename(attachment.name)
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        Task {
            do {
                try await store.downloadGroupAttachment(roomKey: room.id, eventId: eventId, attachment: attachment, to: dest)
            } catch {
                store.bannerError = error.localizedDescription
            }
        }
    }
}

// MARK: - Group Inspector View (Members, Context & Disband)

public struct GroupInspectorView: View {
    @Bindable var store: WorkspaceStore
    let room: GroupChatRoom

    @State private var nameDraft = ""
    @State private var purposeDraft = ""
    @State private var notesDraft = ""
    @State private var routingDraft: GroupChatRouting = .auto
    @State private var leadMemberDraft: String = ""
    @State private var confirmDisband = false

    private var state: GroupChatState? { store.groupStatesByRoom[room.id] }

    public var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(l.t("群聊名称", "Room Name"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                    HStack {
                        TextField("", text: $nameDraft)
                            .textFieldStyle(.roundedBorder)
                        Button(l.t("改名", "Save")) {
                            Task { try? await store.renameGroupRoom(roomKey: room.id, name: nameDraft) }
                        }
                        .controlSize(.small)
                    }
                }

                Divider()

                VStack(alignment: .leading, spacing: 6) {
                    Text(l.t("成员 (\(room.members.count))", "Members (\(room.members.count))"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                    ForEach(room.members) { member in
                        HStack(spacing: 8) {
                            let avatar = store.bots.first(where: { $0.accountId == room.accountId && $0.profileName == member.profile })?.avatar ?? BotAvatarConfig()
                            HermesFaceView(avatar: avatar, state: .idle, size: 22, animated: false, followCursor: false)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(member.name).font(.system(size: 12, weight: .medium))
                                if let handle = member.handle {
                                    Text("@\(handle)")
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                        }
                    }
                }

                Divider()

                VStack(alignment: .leading, spacing: 8) {
                    Text(l.t("群聊上下文与路由", "Context & Routing"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(.secondary)

                    Picker(l.t("路由模式", "Routing"), selection: $routingDraft) {
                        Text(l.t("自动路由", "Auto")).tag(GroupChatRouting.auto)
                        Text(l.t("全体回复", "Everyone")).tag(GroupChatRouting.everyone)
                        Text(l.t("主责成员", "Lead")).tag(GroupChatRouting.lead)
                    }
                    .controlSize(.small)

                    if routingDraft == .lead {
                        Picker(l.t("主责成员", "Lead Member"), selection: $leadMemberDraft) {
                            ForEach(room.members) { m in
                                Text(m.name).tag(m.id)
                            }
                        }
                        .controlSize(.small)
                    }

                    TextField(l.t("群聊目标 (Purpose)", "Room purpose"), text: $purposeDraft)
                        .textFieldStyle(.roundedBorder)
                    TextEditor(text: $notesDraft)
                        .font(.system(size: 12))
                        .frame(height: 80)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12), lineWidth: 1))

                    Button(l.t("保存上下文", "Save Context")) {
                        Task {
                            do {
                                try await store.updateGroupContext(
                                    roomKey: room.id,
                                    purpose: purposeDraft,
                                    notes: notesDraft,
                                    routing: routingDraft,
                                    leadMemberId: routingDraft == .lead ? leadMemberDraft : nil
                                )
                            } catch {
                                store.bannerError = error.localizedDescription
                            }
                        }
                    }
                    .controlSize(.small)
                }

                Divider()

                Button(l.t("解散群聊", "Disband Group Chat"), role: .destructive) {
                    confirmDisband = true
                }
                .controlSize(.small)
            }
            .padding(12)
        }
        .inspectorColumnWidth(min: 240, ideal: 280, max: 360)
        .onAppear { syncDrafts() }
        .onChange(of: state) { _, _ in syncDrafts() }
        .alert(l.t("确认解散群聊？", "Disband this group chat?"), isPresented: $confirmDisband) {
            Button(l.t("取消", "Cancel"), role: .cancel) {}
            Button(l.t("解散", "Disband"), role: .destructive) {
                Task { try? await store.disbandGroupRoom(roomKey: room.id) }
            }
        }
    }

    private func syncDrafts() {
        nameDraft = room.name
        if let ctx = state?.context {
            purposeDraft = ctx.purpose
            notesDraft = ctx.notes
            routingDraft = ctx.routing ?? .auto
            leadMemberDraft = ctx.leadMemberId ?? room.members.first?.id ?? ""
        } else {
            leadMemberDraft = room.members.first?.id ?? ""
        }
    }
}

// MARK: - Create Group Chat Sheet

public struct CreateGroupChatSheet: View {
    @Bindable var store: WorkspaceStore
    @Environment(\.dismiss) private var dismiss

    @State private var selectedAccountId: String = ""
    @State private var roomName: String = ""
    @State private var selectedBotIds: Set<String> = []
    @State private var errorMessage: String?
    @State private var isCreating = false

    private var dashboardAccounts: [AccountRecord] {
        store.accounts.filter { $0.authMode == .dashboard && $0.signedIn }
    }

    private var candidateBots: [BotProfile] {
        store.bots.filter { $0.accountId == selectedAccountId }
    }

    public var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Label(l.t("创建多 Bot 群聊", "New Multi-Bot Group Chat"), systemImage: "person.3.fill")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                }.buttonStyle(.plain)
            }

            if dashboardAccounts.isEmpty {
                Text(l.t("请先接入至少一个 Hermes Dashboard 网关（包含 2 个以上 Bot）。", "Connect a Hermes Dashboard gateway with at least 2 bots first."))
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
            } else {
                Picker(l.t("所属网关", "Gateway"), selection: $selectedAccountId) {
                    ForEach(dashboardAccounts) { acc in
                        Text(acc.displayName).tag(acc.id)
                    }
                }
                TextField(l.t("群聊名称", "Room Name"), text: $roomName, prompt: Text(l.t("例如：架构评审小组", "e.g. Architecture Review")))
                    .textFieldStyle(.roundedBorder)

                Text(l.t("选择成员（2–6 位 Bot，已选 \(selectedBotIds.count) 位）", "Select 2–6 Bots (\(selectedBotIds.count) selected)"))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.secondary)

                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(candidateBots) { bot in
                            Toggle(isOn: Binding(
                                get: { selectedBotIds.contains(bot.id) },
                                set: { checked in
                                    if checked { selectedBotIds.insert(bot.id) }
                                    else { selectedBotIds.remove(bot.id) }
                                }
                            )) {
                                HStack(spacing: 8) {
                                    HermesFaceView(avatar: bot.avatar, state: .idle, size: 22, animated: false, followCursor: false)
                                    Text(bot.title).font(.system(size: 12.5))
                                    Text("@\(bot.profileName)")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
                .frame(maxHeight: 180)
            }

            if let errorMessage {
                Text(errorMessage).font(.system(size: 12)).foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { dismiss() }
                Button(l.t("创建群聊", "Create")) { submit() }
                    .buttonStyle(.borderedProminent)
                    .disabled(isCreating || selectedBotIds.count < 2 || selectedBotIds.count > 6 || roomName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(18)
        .frame(width: 440)
        .onAppear {
            if selectedAccountId.isEmpty {
                selectedAccountId = dashboardAccounts.first?.id ?? ""
            }
        }
    }

    private func submit() {
        let picked = candidateBots.filter { selectedBotIds.contains($0.id) }
        let members = picked.enumerated().map { idx, bot in
            let safeHandle = bot.profileName.replacingOccurrences(of: " ", with: "_").replacingOccurrences(of: "@", with: "")
            let finalHandle = GroupChatValidation.reservedHandles.contains(safeHandle.lowercased()) ? "\(safeHandle)_\(idx + 1)" : safeHandle
            return GroupChatMemberInput(
                memberId: "m-\(bot.profileName)",
                profile: bot.profileName,
                handle: finalHandle.isEmpty ? "bot_\(idx + 1)" : finalHandle,
                displayName: bot.title,
                target: GroupChatMemberTarget(kind: "local", profile: bot.profileName)
            )
        }
        isCreating = true
        errorMessage = nil
        Task {
            do {
                _ = try await store.createGroupRoom(accountId: selectedAccountId, name: roomName, members: members)
                dismiss()
            } catch {
                errorMessage = error.localizedDescription
            }
            isCreating = false
        }
    }
}
