import AppKit
import HermesCore
import SwiftUI
import UniformTypeIdentifiers

public struct ChatView: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    @Binding var inspectorPresented: Bool
    @Binding var avatarEditorBot: BotProfile?

    @State private var pendingAttachments: [AttachmentItem] = []
    @State private var pendingQuote: ReplyQuote?
    @State private var lightboxPayload: LightboxPayload?
    @State private var showExportSheet = false
    @State private var showBackgroundProcesses = false
    @State private var showModelPicker = false
    @State private var showTimelineRail = true
    @State private var focusedMessageId: String?
    @State private var isNearBottom: Bool = true
    @State private var composerHeight: CGFloat = 34
    @State private var composerFocusTrigger: Int = 0
    @State private var isDropTargeted: Bool = false

    // Tracks previous feed bounds so prepending older history never yanks scroll back to bottom
    @State private var prevScopeKey: String = ""
    @State private var prevFirstMessageId: String?
    @State private var prevLastMessageId: String?

    private let maxContentWidth: CGFloat = 820

    private var currentScope: String {
        store.conversationScope(botId: bot.id, sessionId: bot.activeSessionId)
    }
    private var messages: [ChatMessage] { store.currentMessages(for: bot) }
    private var sessions: [SessionSummary] { store.currentSessions(for: bot) }
    private var activeSession: SessionSummary? {
        sessions.first(where: { $0.id == bot.activeSessionId })
    }
    private var timelineAnchors: [TimelineAnchor] { TimelineRailHelper.buildAnchors(from: messages) }
    private var subagents: [SubagentView] { store.subagentsByBot[bot.id] ?? [] }
    private var backgroundProcesses: [BackgroundProcessView] { store.backgroundProcessesByBot[bot.id] ?? [] }
    private var pagination: SessionPaginationState? { store.currentPagination(for: bot) }
    private var queuedSends: [QueuedSendItem] { store.queuedSends(for: bot.id) }
    private var isStreaming: Bool { store.streamingBotIds.contains(bot.id) }
    private var isSyncingCurrentSession: Bool { store.isSyncingCurrentSession(for: bot) }
    private var isLoadingEarlier: Bool {
        store.loadingEarlierScopes.contains(currentScope)
    }
    private var pendingApprovals: [ApprovalRequest] { store.approvalsByBot[bot.id] ?? [] }
    private var pendingClarifies: [ClarifyRequest] { store.clarifiesByBot[bot.id] ?? [] }
    private var account: AccountRecord? { store.account(for: bot) }
    private var canRewindMessages: Bool {
        account?.authMode == .dashboard
            && !isStreaming
            && bot.activeSessionId != nil
            && !(bot.activeSessionId?.hasPrefix("draft-") ?? true)
    }

    private var draftBinding: Binding<String> {
        Binding(
            get: { store.draftText(for: bot) },
            set: { store.setDraftText($0, for: bot) }
        )
    }

    private var currentDraftText: String {
        store.draftText(for: bot)
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            // Optional error banner
            if let error = store.bannerError, !error.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color.orange)
                    Text(error)
                        .font(.system(size: 12))
                        .lineLimit(2)
                    Spacer()
                    Button {
                        store.bannerError = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color.orange.opacity(0.11))
                Divider()
            }

            if !subagents.isEmpty {
                SubagentProgressBanner(subagents: subagents, l10n: l)
                Divider()
            }

            // Main conversation surface
            ZStack(alignment: .top) {
                if messages.isEmpty && isSyncingCurrentSession {
                    syncingEmptyState(l: l)
                } else if messages.isEmpty {
                    emptyState(l: l)
                } else {
                    messageFeed(l: l)
                }

                // Subtle floating syncing pill when refreshing non-empty transcript
                if !messages.isEmpty && isSyncingCurrentSession && !isStreaming {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini).scaleEffect(0.75)
                        Text(l.t("正在同步最新消息…", "Syncing latest messages…"))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 5)
                    .background(.regularMaterial, in: Capsule())
                    .overlay(Capsule().stroke(Color.primary.opacity(0.08), lineWidth: 0.5))
                    .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
                    .padding(.top, 10)
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            // Floating card composer area
            composerArea(l: l)
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .overlay {
            if isDropTargeted {
                RoundedRectangle(cornerRadius: 14)
                    .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 2, dash: [6, 5]))
                    .background(Color.accentColor.opacity(0.07).clipShape(RoundedRectangle(cornerRadius: 14)))
                    .overlay {
                        VStack(spacing: 8) {
                            Image(systemName: "arrow.down.doc.fill")
                                .font(.system(size: 28))
                                .foregroundStyle(Color.accentColor)
                            Text(l.t("松开以添加图片或文件附件", "Drop images or files to attach"))
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(Color.accentColor)
                        }
                    }
                    .padding(12)
                    .allowsHitTesting(false)
            }
        }
        .onDrop(of: [.fileURL, .image], isTargeted: $isDropTargeted) { providers in
            handleDroppedProviders(providers)
        }
        .toolbar {
            ToolbarItem(placement: .navigation) {
                HStack(spacing: 9) {
                    Button {
                        avatarEditorBot = bot
                    } label: {
                        HermesFaceView(
                            avatar: bot.avatar,
                            state: store.faceState(for: bot),
                            size: 26,
                            animated: true,
                            followCursor: true
                        )
                    }
                    .buttonStyle(.plain)
                    .help(l.t("点击更换造型与配色", "Customize bot shape & color"))

                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 6) {
                            Text(bot.title)
                                .font(.system(size: 13.5, weight: .semibold))
                                .lineLimit(1)

                            // Quick session switcher menu right in the header
                            sessionSwitcherMenu(l: l)
                        }

                        HStack(spacing: 5) {
                            if let model = bot.model ?? account?.model {
                                if account?.authMode == .dashboard {
                                    Button {
                                        showModelPicker.toggle()
                                    } label: {
                                        HStack(spacing: 3) {
                                            Text(model)
                                                .font(.system(size: 11))
                                                .lineLimit(1)
                                            if let effort = store.sessionModelByBot[bot.id]?.reasoningEffort {
                                                Text("· \(effort.displayName)")
                                                    .font(.system(size: 10.5))
                                            }
                                            Image(systemName: "chevron.down")
                                                .font(.system(size: 8, weight: .semibold))
                                        }
                                        .foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                    .popover(isPresented: $showModelPicker, arrowEdge: .bottom) {
                                        SessionModelPickerPopover(store: store, bot: bot)
                                    }
                                    .help(l.t("切换会话模型与推理强度", "Switch session model & reasoning effort"))
                                } else {
                                    Text(model)
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            if isStreaming, let activity = store.activityTextByBot[bot.id] {
                                Text("· \(activity)")
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(Color.accentColor)
                                    .lineLimit(1)
                            }
                        }
                    }
                }
            }

            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    Task { await store.refreshSessions(for: bot, refreshActiveMessages: true) }
                } label: {
                    Label(l.t("同步对话", "Sync Chat"), systemImage: "arrow.clockwise")
                }
                .disabled(isSyncingCurrentSession)
                .help(l.t("同步最新会话与消息 (⌘R)", "Sync sessions & messages (⌘R)"))

                Button {
                    store.createNewSession(for: bot.id)
                    composerFocusTrigger += 1
                } label: {
                    Label(l.t("新建对话", "New Chat"), systemImage: "square.and.pencil")
                }
                .disabled(store.sessionCreationBlockedReason(for: bot.id) != nil)
                .help(store.sessionCreationBlockedReason(for: bot.id) ?? l.t("新建对话 (⌘N)", "New Chat (⌘N)"))

                if account?.authMode == .dashboard {
                    Button {
                        NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: bot.id)
                    } label: {
                        Label(l.t("网关配置", "Gateway Config"), systemImage: "slider.horizontal.3")
                    }
                    .help(l.t("打开此 Bot 的网关配置 (⌘⇧,)", "Open Gateway Configuration (⌘⇧,)"))
                }

                Button {
                    showExportSheet = true
                } label: {
                    Label(l.t("导出对话", "Export Chat"), systemImage: "square.and.arrow.up")
                }
                .disabled(messages.isEmpty)
                .help(l.t("导出为 Markdown / HTML (⌘⇧E)", "Export as Markdown / HTML (⌘⇧E)"))

                Button {
                    inspectorPresented.toggle()
                } label: {
                    Label(l.t("详情与进度", "Inspector"), systemImage: "sidebar.right")
                }
                .help(l.t("切换右栏详情 (⌘⇧I)", "Toggle Inspector (⌘⇧I)"))
            }
        }
        .sheet(item: $lightboxPayload) { payload in
            ImageLightboxSheet(payload: payload, l10n: l)
        }
        .sheet(isPresented: $showExportSheet) {
            let currentSessionTitle = activeSession?.title ?? bot.title
            ExportConversationSheet(title: currentSessionTitle, botTitle: bot.title, messages: messages, l10n: l)
        }
        .sheet(isPresented: $showBackgroundProcesses) {
            BackgroundProcessSheet(store: store, botId: bot.id, l10n: l)
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesExportCurrentChat)) { _ in
            if !messages.isEmpty {
                showExportSheet = true
            }
        }
        .onChange(of: currentScope) { _, _ in
            pendingQuote = nil
            pendingAttachments = []
            composerFocusTrigger += 1
        }
    }

    // MARK: - Header Session Switcher

    @ViewBuilder
    private func sessionSwitcherMenu(l: L10n) -> some View {
        let sessionLabel: String = {
            if let active = activeSession {
                return active.isCanonicalBotChat ? l.t("主对话", "Main Chat") : active.title
            }
            return l.t("主对话", "Main Chat")
        }()

        Menu {
            if sessions.contains(where: \.isCanonicalBotChat) && activeSession?.isCanonicalBotChat != true {
                Button {
                    Task { await store.openMainChat(for: bot.id) }
                } label: {
                    Label(l.t("返回主对话 (Bot Chat)", "Return to Main Chat"), systemImage: "house")
                }
            }

            Button {
                store.createNewSession(for: bot.id)
                composerFocusTrigger += 1
            } label: {
                Label(l.t("新建对话", "New Conversation"), systemImage: "square.and.pencil")
            }
            .disabled(store.sessionCreationBlockedReason(for: bot.id) != nil)

            Button {
                Task { await store.refreshSessions(for: bot, refreshActiveMessages: true) }
            } label: {
                Label(l.t("同步会话与消息", "Sync Sessions & Messages"), systemImage: "arrow.clockwise")
            }

            if !sessions.isEmpty {
                Divider()
                ForEach(sessions.prefix(12)) { session in
                    Button {
                        Task { await store.selectSession(botId: bot.id, sessionId: session.id) }
                    } label: {
                        let title = session.isCanonicalBotChat ? l.t("主对话 · Bot Chat", "Main Chat · Bot Chat") : session.title
                        let prefix = session.pinned ? "📌 " : ""
                        if session.id == bot.activeSessionId {
                            Label("\(prefix)\(title)", systemImage: "checkmark")
                        } else {
                            Text("\(prefix)\(title)")
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 3) {
                Text(sessionLabel)
                    .font(.system(size: 11, weight: .medium))
                    .lineLimit(1)
                    .frame(maxWidth: 160, alignment: .leading)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
            }
            .foregroundStyle(.secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(Color.primary.opacity(0.06))
            .clipShape(Capsule())
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .help(l.t("快速切换会话", "Quick switch session"))
    }

    // MARK: - Message Feed with Smart Scroll & Day Dividers

    @ViewBuilder
    private func messageFeed(l: L10n) -> some View {
        ScrollViewReader { proxy in
            ZStack(alignment: .bottomTrailing) {
                ZStack(alignment: .trailing) {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 18) {
                            if pagination?.hasMore == true {
                                HStack {
                                    Spacer()
                                    Button {
                                        Task { await store.loadEarlierMessages(botId: bot.id) }
                                    } label: {
                                        if isLoadingEarlier {
                                            HStack(spacing: 6) {
                                                ProgressView().controlSize(.mini)
                                                Text(l.t("正在加载更早历史…", "Loading earlier messages…"))
                                            }
                                        } else {
                                            Label(l.t("加载更早历史", "Load Earlier Messages"), systemImage: "clock.arrow.circlepath")
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(isLoadingEarlier)
                                    Spacer()
                                }
                                .padding(.bottom, 6)
                            }

                            ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                                let prevMessage = index > 0 ? messages[index - 1] : nil
                                let showDayDivider = prevMessage == nil || !Calendar.current.isDate(prevMessage!.createdAt, inSameDayAs: message.createdAt)
                                let isFirstInRun = showDayDivider
                                    || prevMessage?.role != message.role
                                    || abs(message.createdAt.timeIntervalSince(prevMessage?.createdAt ?? .distantPast)) > 300

                                if showDayDivider {
                                    DayDividerView(date: message.createdAt, l10n: l)
                                }

                                let rewindRowId: Int? = {
                                    guard canRewindMessages,
                                          case .ready(let rowId, _) = HermesRewindHelper.targetRow(for: message) else {
                                        return nil
                                    }
                                    return rowId
                                }()

                                MessageRowView(
                                    store: store,
                                    message: message,
                                    bot: bot,
                                    isFirstInRun: isFirstInRun,
                                    bubbleStyle: store.preferences.bubbleStyle,
                                    smoothStreaming: store.preferences.smoothStreaming,
                                    activityText: message.delivery == .streaming ? store.activityTextByBot[bot.id] : nil,
                                    isHighlighted: focusedMessageId == message.id,
                                    l10n: l,
                                    onOpenLightbox: { payload in lightboxPayload = payload },
                                    onQuote: !message.text.isEmpty ? {
                                        pendingQuote = ReplyQuote(
                                            messageId: message.id,
                                            role: message.role,
                                            snippet: String(message.text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(160))
                                        )
                                        composerFocusTrigger += 1
                                    } : nil,
                                    onRetry: (message.delivery == .failed || message.delivery == .noReply)
                                        ? { _ = store.retryMessage(botId: bot.id, messageId: message.id) }
                                        : nil,
                                    onRewind: rewindRowId.map { rowId in
                                        { Task { await store.rewindSession(botId: bot.id, targetMessageId: rowId) } }
                                    }
                                )
                                .id(message.id)
                            }

                            // Inline approval cards
                            ForEach(pendingApprovals) { approval in
                                ApprovalCardView(approval: approval, l10n: l) { decision in
                                    Task { await store.respondToApproval(botId: bot.id, approval: approval, decision: decision) }
                                }
                                .id("approval-\(approval.id)")
                            }

                            // Inline clarify cards
                            ForEach(pendingClarifies) { clarify in
                                ClarifyCardView(clarify: clarify, l10n: l) { answer in
                                    Task { await store.respondToClarify(botId: bot.id, clarify: clarify, answer: answer) }
                                }
                                .id("clarify-\(clarify.id)")
                            }

                            Color.clear
                                .frame(height: 12)
                                .id("chat-bottom-anchor")
                                .onAppear { isNearBottom = true }
                                .onDisappear { isNearBottom = false }
                        }
                        .frame(maxWidth: maxContentWidth, alignment: .leading)
                        .padding(.leading, 24)
                        .padding(.trailing, showTimelineRail && timelineAnchors.count >= 2 ? 40 : 24)
                        .padding(.vertical, 18)
                        .frame(maxWidth: .infinity)
                    }

                    if showTimelineRail && timelineAnchors.count >= 2 {
                        TimelineRailView(
                            anchors: timelineAnchors,
                            activeMessageId: focusedMessageId ?? timelineAnchors.last?.messageId,
                            chinese: store.preferences.language != .english
                        ) { anchor in
                            focusedMessageId = anchor.messageId
                            isNearBottom = false
                            withAnimation(.easeInOut(duration: 0.22)) {
                                proxy.scrollTo(anchor.messageId, anchor: .top)
                            }
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                                if focusedMessageId == anchor.messageId {
                                    focusedMessageId = nil
                                }
                            }
                        }
                        .padding(.trailing, 4)
                    }
                }

                // Floating Jump-to-Latest pill whenever user scrolled up
                if !isNearBottom {
                    Button {
                        isNearBottom = true
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 11, weight: .semibold))
                            Text(isStreaming ? l.t("跟随最新回复", "Follow reply") : l.t("回到底部", "Jump to latest"))
                                .font(.system(size: 11.5, weight: .medium))
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(.regularMaterial, in: Capsule())
                        .overlay(Capsule().stroke(Color.primary.opacity(0.1), lineWidth: 0.5))
                        .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, showTimelineRail && timelineAnchors.count >= 2 ? 32 : 20)
                    .padding(.bottom, 14)
                    .transition(.opacity.combined(with: .scale(scale: 0.94)))
                }
            }
            .onAppear {
                prevScopeKey = currentScope
                prevFirstMessageId = messages.first?.id
                prevLastMessageId = messages.last?.id
                isNearBottom = true
                proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
            }
            .onChange(of: currentScope) { _, newScope in
                prevScopeKey = newScope
                prevFirstMessageId = messages.first?.id
                prevLastMessageId = messages.last?.id
                isNearBottom = true
                DispatchQueue.main.async {
                    proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                }
            }
            .onChange(of: messages.count) { _, _ in
                let firstId = messages.first?.id
                let lastId = messages.last?.id
                defer {
                    prevFirstMessageId = firstId
                    prevLastMessageId = lastId
                }
                // Prepended older history (`loadEarlierMessages`): DO NOT yank scroll back to bottom!
                if firstId != prevFirstMessageId && lastId == prevLastMessageId && prevLastMessageId != nil {
                    return
                }
                let userJustSent = messages.last?.role == .user || (messages.count >= 2 && messages.last?.delivery == .streaming && messages[messages.count - 2].role == .user)
                if isNearBottom || userJustSent || prevLastMessageId == nil {
                    isNearBottom = true
                    withAnimation(.easeOut(duration: 0.16)) {
                        proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                    }
                }
            }
            .onChange(of: messages.last?.text.count ?? 0) { _, _ in
                // Only auto-follow streaming text if the user hasn't scrolled up to read earlier messages
                if isNearBottom {
                    proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                }
            }
        }
    }

    // MARK: - Empty & Syncing States

    @ViewBuilder
    private func syncingEmptyState(l: L10n) -> some View {
        VStack(spacing: 14) {
            Spacer()
            HermesFaceView(
                avatar: bot.avatar,
                state: .thinking,
                size: 62,
                animated: true,
                followCursor: false
            )
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(l.t("正在同步会话历史…", "Syncing conversation history…"))
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private func emptyState(l: L10n) -> some View {
        let starters: [String] = [
            l.t("你能帮我做什么？", "What can you help me with?"),
            l.t("帮我整理一份简短的团队进度更新", "Draft a short status update for the team"),
            l.t("给一个新项目想五个有创意的名字", "Brainstorm five names for a side project")
        ]
        VStack(spacing: 16) {
            Spacer()
            Button {
                avatarEditorBot = bot
            } label: {
                HermesFaceView(
                    avatar: bot.avatar,
                    state: store.faceState(for: bot),
                    size: 74,
                    animated: true,
                    followCursor: true
                )
            }
            .buttonStyle(.plain)
            .help(l.t("点击更换造型与配色", "Customize avatar"))

            VStack(spacing: 6) {
                Text(bot.title)
                    .font(.system(size: 19, weight: .semibold))

                if let model = bot.model ?? account?.model {
                    Text(model)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 3)
                        .background(Color.primary.opacity(0.055))
                        .clipShape(Capsule())
                }
            }

            HStack(spacing: 8) {
                ForEach(starters, id: \.self) { prompt in
                    Button {
                        store.sendMessage(botId: bot.id, rawText: prompt)
                    } label: {
                        Text(prompt)
                            .font(.system(size: 12.5))
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(Color(nsColor: .controlBackgroundColor))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10)
                                    .stroke(Color.primary.opacity(0.09), lineWidth: 0.75)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.top, 4)

            Spacer()
        }
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Refined Floating Card Composer

    @ViewBuilder
    private func composerArea(l: L10n) -> some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                let runningProcs = backgroundProcesses.filter { $0.status.lowercased() == "running" }
                if !runningProcs.isEmpty {
                    Button {
                        showBackgroundProcesses = true
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "terminal")
                                .font(.system(size: 11))
                            Text(l.t("后台脚本运行中 · \(runningProcs.count)", "Background scripts running · \(runningProcs.count)"))
                                .font(.system(size: 11.5))
                            Image(systemName: "chevron.right")
                                .font(.system(size: 10))
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Color.primary.opacity(0.06))
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }

                if let quote = pendingQuote {
                    HStack(spacing: 8) {
                        RoundedRectangle(cornerRadius: 1.5)
                            .fill(Color.accentColor)
                            .frame(width: 3, height: 22)
                        Text(quote.snippet)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                        Spacer()
                        Button {
                            pendingQuote = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Color.primary.opacity(0.045))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                }

                if !queuedSends.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Image(systemName: "text.badge.plus")
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                            Text(l.t("待发送队列 (\(queuedSends.count))", "Queued (\(queuedSends.count))"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(.secondary)
                            Spacer()
                        }
                        ForEach(queuedSends) { item in
                            HStack(spacing: 6) {
                                Text(item.text.isEmpty ? l.t("[\(item.attachments.count) 附件]", "[\(item.attachments.count) attachments]") : item.text)
                                    .font(.system(size: 11.5))
                                    .lineLimit(1)
                                    .foregroundStyle(.primary)
                                Spacer()
                                Button {
                                    store.cancelQueuedSend(botId: bot.id, itemId: item.id)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .help(l.t("取消排队", "Remove from queue"))
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.primary.opacity(0.05))
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                    }
                }

                if isStreaming {
                    HStack(spacing: 8) {
                        Text(l.t("回复中发送方式", "While replying"))
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                        Picker("", selection: Binding(
                            get: { store.preferences.busySendMode },
                            set: { newMode in
                                store.preferences.busySendMode = newMode
                                store.scheduleSave()
                            }
                        )) {
                            Text(l.t("排队", "Queue")).tag(BusySendMode.queue)
                            if account?.authMode == .dashboard {
                                Text(l.t("插话 Steer", "Steer")).tag(BusySendMode.steer)
                            }
                            Text(l.t("停止并发送", "Stop & Send")).tag(BusySendMode.stopAndSend)
                        }
                        .pickerStyle(.segmented)
                        .controlSize(.mini)
                        .frame(maxWidth: 260)
                        Spacer()
                    }
                }

                if store.voiceController.isRecording || store.voiceController.isTranscribing || store.voiceController.cachedRetryWAVData != nil {
                    HStack(spacing: 8) {
                        if store.voiceController.isRecording {
                            Circle().fill(Color.red).frame(width: 8, height: 8)
                            Text(store.voiceController.partialTranscript.isEmpty
                                 ? l.t("正在聆听…", "Listening…")
                                 : store.voiceController.partialTranscript)
                                .font(.system(size: 12))
                                .lineLimit(2)
                            Spacer()
                            ProgressView(value: Double(store.voiceController.audioLevel))
                                .frame(width: 54)
                            Button(l.t("完成", "Done")) {
                                store.toggleVoiceInput(botId: bot.id) { text in
                                    let existing = store.draftText(for: bot)
                                    store.setDraftText(existing.isEmpty ? text : "\(existing) \(text)", for: bot)
                                }
                            }
                            .controlSize(.small)
                            Button(l.t("取消", "Cancel")) {
                                store.voiceController.cancel()
                            }
                            .controlSize(.small)
                        } else if store.voiceController.isTranscribing {
                            ProgressView().controlSize(.mini)
                            Text(l.t("正在转写语音…", "Transcribing voice…"))
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                            Spacer()
                        } else if store.voiceController.cachedRetryWAVData != nil {
                            Image(systemName: "waveform.badge.exclamationmark").foregroundStyle(Color.orange)
                            Text(store.voiceController.errorMessage ?? l.t("语音转写失败", "Voice transcription failed"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button(l.t("重试转写", "Retry")) {
                                store.retryCachedVoiceTranscription()
                            }
                            .controlSize(.small)
                            Button {
                                store.voiceController.cachedRetryWAVData = nil
                            } label: {
                                Image(systemName: "xmark")
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Color.accentColor.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                }

                // Rounded composer card
                VStack(alignment: .leading, spacing: 6) {
                    if !pendingAttachments.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(pendingAttachments) { att in
                                    ComposerAttachmentChip(attachment: att) {
                                        pendingAttachments.removeAll { $0.id == att.id }
                                    }
                                }
                            }
                            .padding(.top, 2)
                        }
                    }

                    HStack(alignment: .bottom, spacing: 8) {
                        Button {
                            pickAttachments()
                        } label: {
                            Image(systemName: "paperclip")
                                .font(.system(size: 14))
                                .foregroundStyle(.secondary)
                                .frame(width: 28, height: 28)
                        }
                        .buttonStyle(.borderless)
                        .help(l.t("添加图片或文件（支持拖拽或 ⌘V 粘贴截图）", "Attach image or file (supports drag & drop or ⌘V screenshot paste)"))

                        if account?.authMode == .dashboard {
                            Button {
                                store.toggleVoiceInput(botId: bot.id) { text in
                                    let existing = store.draftText(for: bot)
                                    store.setDraftText(existing.isEmpty ? text : "\(existing) \(text)", for: bot)
                                }
                            } label: {
                                Image(systemName: store.voiceController.isRecording ? "mic.circle.fill" : "mic")
                                    .font(.system(size: 14))
                                    .foregroundStyle(store.voiceController.isRecording ? Color.red : Color.secondary)
                                    .frame(width: 28, height: 28)
                            }
                            .buttonStyle(.borderless)
                            .help(store.voiceController.isRecording ? l.t("停止录音并转写", "Stop & transcribe") : l.t("语音输入", "Voice input"))
                        }

                        ZStack(alignment: .topLeading) {
                            if currentDraftText.isEmpty {
                                Text(isStreaming
                                     ? l.t("回复中：输入内容可排队或插话引导…", "Streaming: type to queue or steer…")
                                     : l.t("给 \(bot.title) 发消息… (⏎ 发送，⇧⏎ 换行，⌘V 粘贴截图)", "Message \(bot.title)… (⏎ send, ⇧⏎ newline, ⌘V paste image)"))
                                    .font(.system(size: 13.5))
                                    .foregroundStyle(.tertiary)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 7)
                                    .allowsHitTesting(false)
                            }
                            NativeComposerTextView(
                                text: draftBinding,
                                placeholder: "",
                                sendOnEnter: store.preferences.sendOnEnter,
                                focusTrigger: composerFocusTrigger,
                                dynamicHeight: $composerHeight,
                                onSubmit: { submitDraft() },
                                onPasteAttachments: { items in
                                    pendingAttachments.append(contentsOf: items)
                                }
                            )
                            .frame(height: composerHeight)
                        }

                        if isStreaming {
                            if canSend {
                                Button {
                                    submitDraft()
                                } label: {
                                    Image(systemName: store.preferences.busySendMode == .stopAndSend ? "arrow.clockwise.circle.fill" : "arrow.up.circle.fill")
                                        .font(.system(size: 24))
                                        .foregroundStyle(Color.accentColor)
                                }
                                .buttonStyle(.plain)
                                .help(busySendTooltip(l: l))
                            }
                            Button {
                                store.stopGeneration(botId: bot.id)
                            } label: {
                                Image(systemName: "stop.circle.fill")
                                    .font(.system(size: 24))
                                    .foregroundStyle(Color.red)
                            }
                            .buttonStyle(.plain)
                            .help(l.t("停止生成", "Stop generation"))
                        } else {
                            Button {
                                submitDraft()
                            } label: {
                                Image(systemName: "arrow.up.circle.fill")
                                    .font(.system(size: 24))
                                    .foregroundStyle(canSend ? Color.accentColor : Color.secondary.opacity(0.35))
                            }
                            .buttonStyle(.plain)
                            .disabled(!canSend)
                            .help(l.t("发送消息 (⏎)", "Send message (⏎)"))
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 14))
                .overlay(
                    RoundedRectangle(cornerRadius: 14)
                        .stroke(Color.primary.opacity(0.11), lineWidth: 1)
                )
                .shadow(color: .black.opacity(0.05), radius: 8, y: 2)
            }
            .frame(maxWidth: maxContentWidth)
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 14)
            .frame(maxWidth: .infinity)
        }
        .background(Color(nsColor: .windowBackgroundColor))
    }

    private var canSend: Bool {
        !currentDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingAttachments.isEmpty
    }

    private func busySendTooltip(l: L10n) -> String {
        switch store.preferences.busySendMode {
        case .queue: return l.t("加入发送队列", "Add to send queue")
        case .steer: return l.t("追加引导 (Steer)", "Steer turn")
        case .stopAndSend: return l.t("停止当前回复并立即发送", "Stop reply and send now")
        }
    }

    private func submitDraft() {
        guard canSend else { return }
        let text = currentDraftText
        let atts = pendingAttachments
        let quote = pendingQuote
        store.setDraftText("", for: bot)
        pendingAttachments = []
        pendingQuote = nil
        composerHeight = 34
        isNearBottom = true
        store.sendMessage(botId: bot.id, rawText: text, attachments: atts, replyQuote: quote)
    }

    private func pickAttachments() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        guard panel.runModal() == .OK else { return }
        appendFileURLs(panel.urls)
    }

    private func appendFileURLs(_ urls: [URL]) {
        for url in urls.prefix(8) {
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else { continue }
            guard let data = try? Data(contentsOf: url), data.count <= 12 * 1024 * 1024 else { continue }
            let utType = UTType(filenameExtension: url.pathExtension)
            let mime = utType?.preferredMIMEType ?? "application/octet-stream"
            let isImage = utType?.conforms(to: .image) ?? false
            let item = AttachmentItem(
                name: HermesValidation.sanitizeDownloadFilename(url.lastPathComponent),
                mimeType: mime,
                isImage: isImage,
                localPath: url.path,
                byteSize: data.count,
                base64Data: data.base64EncodedString()
            )
            pendingAttachments.append(item)
        }
    }

    private func handleDroppedProviders(_ providers: [NSItemProvider]) -> Bool {
        var accepted = false
        for provider in providers.prefix(8) {
            if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                accepted = true
                provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                    let resolvedURL: URL?
                    if let data = item as? Data {
                        resolvedURL = URL(dataRepresentation: data, relativeTo: nil)
                    } else if let url = item as? URL {
                        resolvedURL = url
                    } else {
                        resolvedURL = nil
                    }
                    guard let url = resolvedURL else { return }
                    DispatchQueue.main.async {
                        self.appendFileURLs([url])
                    }
                }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                accepted = true
                provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                    guard let data, data.count <= 12 * 1024 * 1024 else { return }
                    DispatchQueue.main.async {
                        let stamp = Int(Date().timeIntervalSince1970)
                        self.pendingAttachments.append(AttachmentItem(
                            name: "dropped-image-\(stamp).png",
                            mimeType: "image/png",
                            isImage: true,
                            byteSize: data.count,
                            base64Data: data.base64EncodedString()
                        ))
                    }
                }
            }
        }
        return accepted
    }
}

// MARK: - Composer Attachment Preview Chip

private struct ComposerAttachmentChip: View {
    let attachment: AttachmentItem
    let onRemove: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            if attachment.isImage,
               let b64 = attachment.base64Data,
               let data = Data(base64Encoded: b64),
               let nsImg = NSImage(data: data) {
                Image(nsImage: nsImg)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 24, height: 24)
                    .clipShape(RoundedRectangle(cornerRadius: 5))
            } else {
                Image(systemName: attachment.isImage ? "photo" : "doc.fill")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
            }
            Text(attachment.name)
                .font(.system(size: 11.5))
                .lineLimit(1)
                .frame(maxWidth: 140, alignment: .leading)
            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(Color.primary.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

// MARK: - Day Divider

private struct DayDividerView: View {
    let date: Date
    let l10n: L10n

    var body: some View {
        HStack(spacing: 12) {
            Rectangle()
                .fill(Color.primary.opacity(0.07))
                .frame(height: 0.5)
            Text(RelativeTimeFormatter.dayDivider(date, l10n: l10n))
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.tertiary)
                .fixedSize()
            Rectangle()
                .fill(Color.primary.opacity(0.07))
                .frame(height: 0.5)
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Editorial Message Row

private struct MessageRowView: View {
    @Bindable var store: WorkspaceStore
    let message: ChatMessage
    let bot: BotProfile
    let isFirstInRun: Bool
    let bubbleStyle: BubbleStylePreset
    let smoothStreaming: Bool
    let activityText: String?
    var isHighlighted: Bool = false
    let l10n: L10n
    var onOpenLightbox: ((LightboxPayload) -> Void)? = nil
    var onQuote: (() -> Void)? = nil
    var onRetry: (() -> Void)? = nil
    var onRewind: (() -> Void)? = nil

    @State private var showReasoning = false
    @State private var showTools = false
    @State private var copied = false
    @State private var isHovered = false

    private var isUser: Bool { message.role == .user }

    private var userBubbleColor: Color {
        switch bubbleStyle {
        case .classic: return Color.accentColor
        case .ocean: return Color(red: 0.08, green: 0.45, blue: 0.85)
        case .graphite: return Color(red: 0.24, green: 0.25, blue: 0.28)
        case .forest: return Color(red: 0.14, green: 0.55, blue: 0.38)
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 11) {
            if isUser {
                Spacer(minLength: 72)
            } else {
                if isFirstInRun {
                    HermesFaceView(
                        avatar: bot.avatar,
                        state: message.delivery == .streaming ? .streaming : .idle,
                        size: 28,
                        animated: message.delivery == .streaming,
                        followCursor: false
                    )
                    .padding(.top, 1)
                } else {
                    Color.clear.frame(width: 28, height: 1)
                }
            }

            VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
                // Assistant sender header on first message of a run
                if !isUser && isFirstInRun {
                    HStack(spacing: 6) {
                        Text(bot.title)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(.primary)
                        Text(message.createdAt.formatted(date: .omitted, time: .shortened))
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                }

                // Collapsible reasoning drawer
                if let reasoning = message.reasoning, !reasoning.isEmpty {
                    DisclosureGroup(isExpanded: $showReasoning) {
                        Text(reasoning)
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .lineSpacing(3)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 5)
                    } label: {
                        Label(l10n.t("思考过程", "Reasoning"), systemImage: "sparkles")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(Color.primary.opacity(0.035))
                    .clipShape(RoundedRectangle(cornerRadius: 9))
                    .overlay(
                        RoundedRectangle(cornerRadius: 9)
                            .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
                    )
                }

                // Collapsible tool call summary (for both live and reloaded history!)
                if !message.tools.isEmpty {
                    DisclosureGroup(isExpanded: $showTools) {
                        VStack(alignment: .leading, spacing: 5) {
                            ForEach(message.tools) { tool in
                                HStack(alignment: .top, spacing: 7) {
                                    toolStatusIcon(tool.status)
                                        .padding(.top, 2)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(tool.name)
                                            .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                        if let summary = tool.summary, !summary.isEmpty {
                                            Text(summary)
                                                .font(.system(size: 11))
                                                .foregroundStyle(.secondary)
                                                .lineLimit(2)
                                        }
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.vertical, 2)
                            }
                        }
                        .padding(.top, 5)
                    } label: {
                        HStack(spacing: 6) {
                            let hasRunning = message.tools.contains(where: { $0.status == .running })
                            let hasError = message.tools.contains(where: { $0.status == .errored })
                            if hasRunning {
                                ProgressView().controlSize(.mini).scaleEffect(0.75)
                            } else if hasError {
                                Image(systemName: "exclamationmark.circle.fill")
                                    .font(.system(size: 11))
                                    .foregroundStyle(Color.orange)
                            } else {
                                Image(systemName: "wrench.and.screwdriver")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(.secondary)
                            }
                            Text(hasRunning
                                 ? l10n.t("正在调用工具 (\(message.tools.count))", "Running tools (\(message.tools.count))")
                                 : l10n.t("已调用 \(message.tools.count) 个工具", "Used \(message.tools.count) tools"))
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(Color.primary.opacity(0.035))
                    .clipShape(RoundedRectangle(cornerRadius: 9))
                    .overlay(
                        RoundedRectangle(cornerRadius: 9)
                            .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
                    )
                }

                if let quote = message.replyQuote {
                    HStack(spacing: 6) {
                        RoundedRectangle(cornerRadius: 1)
                            .fill(Color.accentColor.opacity(0.7))
                            .frame(width: 2.5)
                        Text(quote.snippet)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color.primary.opacity(0.05))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                }

                if !message.attachments.isEmpty {
                    let images = message.attachments.filter(\.isImage)
                    let files = message.attachments.filter { !$0.isImage }
                    if !images.isEmpty {
                        HStack(spacing: 8) {
                            ForEach(images) { att in
                                AuthenticatedImageThumbnail(store: store, botId: bot.id, attachment: att) { payload in
                                    onOpenLightbox?(payload)
                                }
                            }
                        }
                    }
                    if !files.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(files) { att in
                                AttachmentDownloadCard(store: store, botId: bot.id, attachment: att, l10n: l10n)
                            }
                        }
                    }
                }

                // Message body: refined user bubble vs clean editorial assistant prose
                if isUser {
                    if !message.text.isEmpty {
                        HermesMarkdownView(text: message.text, isUserBubble: true)
                            .foregroundStyle(.white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 9.5)
                            .background(userBubbleColor)
                            .clipShape(RoundedRectangle(cornerRadius: 16))
                    }
                } else if message.text.isEmpty && message.delivery == .streaming {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text(activityText ?? l10n.t("思考中…", "Thinking…"))
                            .font(.system(size: 12.5))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Color.primary.opacity(0.04))
                    .clipShape(RoundedRectangle(cornerRadius: 11))
                } else if !message.text.isEmpty {
                    StreamingRevealMarkdownView(
                        fullText: message.text,
                        streaming: message.delivery == .streaming,
                        smoothEnabled: smoothStreaming,
                        iuiEnabled: store.preferences.intelligentUIEnabled,
                        iuiHtmlEnabled: store.preferences.intelligentUIHtmlSandboxEnabled,
                        onSendPrompt: { prompt in
                            store.sendMessage(botId: bot.id, rawText: prompt)
                        }
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                // Error / retry row
                if let err = message.errorDetail, !err.isEmpty {
                    HStack(spacing: 8) {
                        Label(err, systemImage: "exclamationmark.circle.fill")
                            .font(.system(size: 11.5))
                            .foregroundStyle(Color.red)
                        if let onRetry {
                            Button(l10n.t("重试", "Retry")) {
                                onRetry()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                        }
                    }
                } else if let onRetry, (message.delivery == .failed || message.delivery == .noReply) {
                    Button(l10n.t("重试发送", "Retry")) {
                        onRetry()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }

                // Clean hover-reveal action bar (stays visible when active/copied/queued)
                let speaking = !isUser && store.speechController.isActive(for: message.id)
                let showFooter = isHovered || copied || speaking || message.delivery == .queued || message.isSteer
                if (!message.text.isEmpty || message.delivery == .queued) && message.delivery != .streaming {
                    HStack(spacing: 10) {
                        if isUser {
                            Text(message.createdAt.formatted(date: .omitted, time: .shortened))
                                .font(.system(size: 10))
                                .foregroundStyle(.tertiary)
                        }
                        if message.delivery == .queued {
                            Label(l10n.t("排队中", "Queued"), systemImage: "clock")
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(.secondary)
                        }
                        if message.isSteer {
                            Text("Steer")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.secondary)
                        }
                        if !message.text.isEmpty {
                            Button {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(message.text, forType: .string)
                                copied = true
                                DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
                            } label: {
                                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                    .font(.system(size: 11))
                                    .foregroundStyle(copied ? Color.green : Color.secondary)
                            }
                            .buttonStyle(.plain)
                            .help(l10n.t("复制全文", "Copy message"))

                            if let onQuote {
                                Button(action: onQuote) {
                                    Image(systemName: "arrowshape.turn.up.left")
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .help(l10n.t("引用回复", "Quote reply"))
                            }

                            if !isUser && store.account(for: bot)?.authMode == .dashboard {
                                Button {
                                    store.toggleSpeakMessage(botId: bot.id, message: message)
                                } label: {
                                    Image(systemName: speaking ? "stop.circle.fill" : "speaker.wave.2")
                                        .font(.system(size: 11))
                                        .foregroundStyle(speaking ? Color.accentColor : Color.secondary)
                                }
                                .buttonStyle(.plain)
                                .help(speaking ? l10n.t("停止朗读", "Stop speaking") : l10n.t("朗读此回复", "Read aloud"))
                            }

                            if let onRewind {
                                Button(action: onRewind) {
                                    Image(systemName: "arrow.uturn.backward")
                                        .font(.system(size: 11))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .help(l10n.t("回退到此消息之前", "Rewind before this message"))
                            }
                        }
                    }
                    .opacity(showFooter ? 1 : 0)
                    .animation(.easeOut(duration: 0.14), value: showFooter)
                }
            }

            if !isUser {
                Spacer(minLength: 28)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, isHighlighted ? 6 : 2)
        .background(isHighlighted ? Color.accentColor.opacity(0.1) : Color.clear)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .onHover { hovering in
            isHovered = hovering
        }
        .contextMenu {
            if !message.text.isEmpty {
                Button(l10n.t("复制全文", "Copy")) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(message.text, forType: .string)
                }
            }
            if let onQuote {
                Button(l10n.t("引用回复", "Quote Reply")) {
                    onQuote()
                }
            }
            if let onRetry {
                Button(l10n.t("重试发送", "Retry")) {
                    onRetry()
                }
            }
            if let onRewind {
                Divider()
                Button(l10n.t("回退到此条消息之前", "Rewind Before This Message"), role: .destructive) {
                    onRewind()
                }
            }
        }
    }

    @ViewBuilder
    private func toolStatusIcon(_ status: ToolStatus) -> some View {
        switch status {
        case .running:
            ProgressView().controlSize(.mini).scaleEffect(0.75)
        case .completed:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 11))
                .foregroundStyle(Color.green)
        case .errored:
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 11))
                .foregroundStyle(Color.red)
        case .unknown:
            Image(systemName: "wrench")
                .font(.system(size: 10.5))
                .foregroundStyle(Color.secondary)
        }
    }
}

// MARK: - Inline Approval & Clarify Cards

private struct ApprovalCardView: View {
    let approval: ApprovalRequest
    let l10n: L10n
    let onDecide: (ApprovalDecision) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "shield.lefthalf.filled.badge.checkmark")
                    .foregroundStyle(Color.orange)
                Text(l10n.t("需要审批：\(approval.toolName)", "Approval Required: \(approval.toolName)"))
                    .font(.system(size: 13, weight: .semibold))
                Spacer()
                if let risk = approval.riskLevel {
                    Text(risk.uppercased())
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.orange.opacity(0.18))
                        .foregroundStyle(Color.orange)
                        .clipShape(Capsule())
                }
            }

            if let desc = approval.description, !desc.isEmpty {
                Text(desc)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }

            if !approval.command.isEmpty {
                Text(approval.command)
                    .font(.system(size: 12, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            }

            HStack(spacing: 8) {
                Button(l10n.t("允许本次", "Allow Once")) { onDecide(.allowOnce) }
                    .buttonStyle(.borderedProminent)
                Button(l10n.t("本会话允许", "Allow Session")) { onDecide(.allowSession) }
                    .buttonStyle(.bordered)
                Spacer()
                Button(l10n.t("拒绝", "Deny"), role: .destructive) { onDecide(.deny) }
                    .buttonStyle(.bordered)
            }
            .controlSize(.small)
        }
        .padding(12)
        .background(Color.orange.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.orange.opacity(0.35), lineWidth: 1)
        )
    }
}

private struct ClarifyCardView: View {
    let clarify: ClarifyRequest
    let l10n: L10n
    let onAnswer: (String) -> Void
    @State private var customAnswer = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(l10n.t("Bot 需要你确认", "Clarification Needed"), systemImage: "questionmark.circle.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color.accentColor)

            Text(clarify.question)
                .font(.system(size: 13))

            if !clarify.options.isEmpty {
                HStack(spacing: 8) {
                    ForEach(clarify.options, id: \.self) { option in
                        Button(option) { onAnswer(option) }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                }
            }

            if clarify.allowCustom {
                HStack(spacing: 6) {
                    TextField(l10n.t("或输入自定义回复…", "Or type a custom answer…"), text: $customAnswer)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                    Button(l10n.t("提交", "Submit")) {
                        let trimmed = customAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        onAnswer(trimmed)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
            }
        }
        .padding(12)
        .background(Color.accentColor.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.accentColor.opacity(0.3), lineWidth: 1)
        )
    }
}
