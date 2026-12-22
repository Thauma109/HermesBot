import AppKit
import HermesCore
import SwiftUI
import UniformTypeIdentifiers

/// 1:1 native macOS replica of Electron `ChatArea.tsx`, `ChatHeader.tsx`,
/// `MessageList.tsx`, `MessageBubble.tsx`, and `Composer.tsx`.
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
    @State private var capsuleHovered: Bool = false

    @State private var prevFirstMessageId: String?
    @State private var prevLastMessageId: String?

    private let maxContentWidth: CGFloat = 820
    private let runGapSeconds: TimeInterval = 5 * 60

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
    private var isDisconnected: Bool {
        account?.signedIn == false || account?.authExpired == true
    }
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

    private var composerExpanded: Bool {
        composerHeight > 44 || !pendingAttachments.isEmpty || pendingQuote != nil
    }

    public var body: some View {
        let l = store.l10n
        VStack(spacing: 0) {
            // Frameless ChatHeader (1:1 parity with ChatHeader.tsx)
            chatHeader(l: l)

            // Optional error banner
            if let error = store.bannerError, !error.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(HermesTheme.statusAttention)
                    Text(error)
                        .font(.system(size: 12))
                        .foregroundStyle(HermesTheme.ink)
                        .lineLimit(2)
                    Spacer()
                    Button {
                        store.bannerError = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(HermesTheme.inkMuted)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(HermesTheme.statusAttention.opacity(0.11))
            }

            if !subagents.isEmpty {
                SubagentProgressBanner(subagents: subagents, l10n: l)
            }

            // Message feed or empty/syncing state
            ZStack(alignment: .top) {
                if messages.isEmpty && isSyncingCurrentSession {
                    syncingEmptyState(l: l)
                } else if messages.isEmpty {
                    emptyState(l: l)
                } else {
                    messageFeed(l: l)
                }

                // Subtle floating syncing pill (mirrors ChatHeader.tsx:310-322)
                if !messages.isEmpty && isSyncingCurrentSession && !isStreaming {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini).scaleEffect(0.72)
                        Text(l.t("正在同步最新消息…", "Syncing latest messages…"))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(HermesTheme.inkSecondary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(HermesTheme.composer.opacity(0.95), in: Capsule())
                    .overlay(Capsule().stroke(HermesTheme.ring, lineWidth: 0.5))
                    .shadow(color: .black.opacity(0.08), radius: 8, y: 2)
                    .padding(.top, 4)
                    .transition(.opacity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            // Floating Pill Composer (1:1 parity with Composer.tsx)
            composerArea(l: l)
        }
        .background(HermesTheme.main)
        .overlay {
            if isDropTargeted {
                RoundedRectangle(cornerRadius: 20)
                    .strokeBorder(HermesTheme.accent600.opacity(0.8), style: StrokeStyle(lineWidth: 2, dash: [6, 5]))
                    .background(HermesTheme.main.opacity(0.72).clipShape(RoundedRectangle(cornerRadius: 20)))
                    .overlay {
                        VStack(spacing: 8) {
                            Image(systemName: "arrow.down.doc.fill")
                                .font(.system(size: 28))
                                .foregroundStyle(.white)
                                .frame(width: 56, height: 56)
                                .background(HermesTheme.accent600)
                                .clipShape(RoundedRectangle(cornerRadius: 16))
                            Text(l.t("松开以添加附件", "Release to add attachments"))
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(HermesTheme.ink)
                            Text(l.t("将添加到当前对话草稿中", "Added to the current conversation draft"))
                                .font(.system(size: 13))
                                .foregroundStyle(HermesTheme.inkSecondary)
                        }
                    }
                    .padding(12)
                    .allowsHitTesting(false)
            }
        }
        .onDrop(of: [.fileURL, .image], isTargeted: $isDropTargeted) { providers in
            handleDroppedProviders(providers)
        }
        .sheet(item: $lightboxPayload) { payload in
            ImageLightboxSheet(payload: payload, l10n: l)
        }
        .sheet(isPresented: $showExportSheet) {
            let title = activeSession.map { $0.title.isEmpty ? bot.title : $0.title } ?? bot.title
            ExportConversationSheet(title: title, botTitle: bot.title, messages: messages, l10n: l)
        }
        .sheet(isPresented: $showBackgroundProcesses) {
            BackgroundProcessSheet(store: store, botId: bot.id, l10n: l)
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesExportCurrentChat)) { _ in
            if !messages.isEmpty {
                showExportSheet = true
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .hermesFocusComposer)) { _ in
            composerFocusTrigger += 1
        }
        .onChange(of: currentScope) { _, _ in
            pendingQuote = nil
            pendingAttachments = []
            composerFocusTrigger += 1
        }
    }

    // MARK: - Centered Floating Capsule ChatHeader (ChatHeader.tsx 1:1)

    @ViewBuilder
    private func chatHeader(l: L10n) -> some View {
        ZStack {
            // Draggable window titlebar region
            WindowDragArea()

            HStack(spacing: 8) {
                Spacer(minLength: 0)

                // Right quiet icon actions (Share + ··· Session Actions)
                HStack(spacing: 4) {
                    if !messages.isEmpty {
                        QuietIconButton(systemName: "square.and.arrow.up", help: l.t("共享 / 导出对话", "Share / Export conversation")) {
                            showExportSheet = true
                        }
                    }

                    Menu {
                        Button {
                            store.createNewSession(for: bot.id)
                            composerFocusTrigger += 1
                        } label: {
                            Label(l.t("开启新对话", "New conversation"), systemImage: "square.and.pencil")
                        }
                        .disabled(store.sessionCreationBlockedReason(for: bot.id) != nil)

                        if account?.authMode == .dashboard && bot.activeSessionId != nil {
                            Button {
                                Task { await store.openMainChat(for: bot.id) }
                            } label: {
                                Label(l.t("返回主对话", "Return to main chat"), systemImage: "bubble.left.and.bubble.right")
                            }
                        }

                        Button {
                            Task { await store.refreshSessions(for: bot, refreshActiveMessages: true) }
                        } label: {
                            Label(l.t("同步对话", "Sync conversation"), systemImage: "arrow.clockwise")
                        }

                        if account?.authMode == .dashboard {
                            Divider()
                            Button {
                                showModelPicker = true
                            } label: {
                                Label(l.t("切换模型与推理强度…", "Switch model & reasoning…"), systemImage: "cpu")
                            }
                            Button {
                                NotificationCenter.default.post(name: .hermesOpenGatewayConfig, object: bot.id)
                            } label: {
                                Label(l.t("网关配置…", "Gateway settings…"), systemImage: "slider.horizontal.3")
                            }
                        }

                        Divider()

                        Button {
                            withAnimation(.easeOut(duration: 0.16)) {
                                inspectorPresented.toggle()
                            }
                        } label: {
                            Label(
                                inspectorPresented ? l.t("隐藏详情 (⌘I)", "Hide details (⌘I)") : l.t("显示详情 (⌘I)", "Show details (⌘I)"),
                                systemImage: "sidebar.right"
                            )
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(HermesTheme.inkSecondary)
                            .frame(width: 30, height: 30)
                            .contentShape(Circle())
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .popover(isPresented: $showModelPicker, arrowEdge: .bottom) {
                        SessionModelPickerPopover(store: store, bot: bot)
                    }
                    .help(l.t("会话操作", "Session actions"))
                }
                .padding(.trailing, 12)
            }

            // Centered Floating Bot Capsule (h-10 rounded-full bg-composer ring-ink/10 shadow-float)
            Button {
                withAnimation(.easeOut(duration: 0.16)) {
                    inspectorPresented.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    ZStack(alignment: .bottomTrailing) {
                        HermesFaceView(
                            avatar: bot.avatar,
                            state: store.faceState(for: bot),
                            size: 28,
                            animated: true,
                            followCursor: false
                        )
                        Circle()
                            .fill(botStatusColor)
                            .frame(width: 8, height: 8)
                            .overlay(Circle().stroke(HermesTheme.composer, lineWidth: 1.5))
                            .offset(x: 1, y: 1)
                    }

                    VStack(alignment: .leading, spacing: 0) {
                        Text(bot.title)
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(HermesTheme.ink)
                            .lineLimit(1)

                        if let subtitle = capsuleSubtitle(l: l) {
                            Text(subtitle)
                                .font(.system(size: 10.5))
                                .foregroundStyle(HermesTheme.inkMuted)
                                .lineLimit(1)
                        }
                    }
                }
                .padding(.leading, 6)
                .padding(.trailing, 14)
                .frame(height: 40)
                .frame(maxWidth: 380)
                .background(capsuleHovered ? HermesTheme.composerHover : HermesTheme.composer, in: Capsule())
                .overlay(Capsule().stroke(HermesTheme.ring, lineWidth: 0.5))
                .shadow(color: .black.opacity(0.08), radius: 10, y: 3)
            }
            .buttonStyle(.plain)
            .onHover { capsuleHovered = $0 }
            .help(l.t("点击展开或收起右侧详情 (⌘I)", "Click to toggle details panel (⌘I)"))
        }
        .frame(height: HermesTheme.headerHeight)
        .padding(.top, 4)
        .background(
            LinearGradient(
                colors: [HermesTheme.main, HermesTheme.main.opacity(0.9), HermesTheme.main.opacity(0.0)],
                startPoint: .top,
                endPoint: .bottom
            )
        )
    }

    private var botStatusColor: Color {
        if !(store.approvalsByBot[bot.id]?.isEmpty ?? true) { return HermesTheme.statusAttention }
        if isDisconnected { return HermesTheme.statusOffline }
        if isStreaming { return HermesTheme.statusBusy }
        return HermesTheme.statusOnline
    }

    private func capsuleSubtitle(l: L10n) -> String? {
        if isDisconnected { return l.t("登录已失效", "Auth expired") }
        if isStreaming, let activity = store.activityTextByBot[bot.id], !activity.isEmpty {
            return activity
        }
        if let active = activeSession, !active.isCanonicalBotChat, !active.title.isEmpty {
            return active.title
        }
        return nil
    }

    // MARK: - Message Feed (Grouped Runs + Smart Scroll)

    private func isSameRun(_ a: ChatMessage?, _ b: ChatMessage?) -> Bool {
        guard let a, let b else { return false }
        return a.role == b.role
            && abs(b.createdAt.timeIntervalSince(a.createdAt)) < runGapSeconds
            && Calendar.current.isDate(a.createdAt, inSameDayAs: b.createdAt)
    }

    @ViewBuilder
    private func messageFeed(l: L10n) -> some View {
        ScrollViewReader { proxy in
            ZStack(alignment: .bottomTrailing) {
                ZStack(alignment: .trailing) {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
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
                                            Text(l.t("加载更早历史", "Load earlier messages"))
                                        }
                                    }
                                    .font(.system(size: 12))
                                    .foregroundStyle(HermesTheme.inkSecondary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 5)
                                    .background(HermesTheme.surface, in: Capsule())
                                    .overlay(Capsule().stroke(HermesTheme.line, lineWidth: 0.5))
                                    .buttonStyle(.plain)
                                    .disabled(isLoadingEarlier)
                                    Spacer()
                                }
                                .padding(.bottom, 12)
                            }

                            ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                                let prevMessage = index > 0 ? messages[index - 1] : nil
                                let nextMessage = index + 1 < messages.count ? messages[index + 1] : nil
                                let showDayDivider = prevMessage == nil || !Calendar.current.isDate(prevMessage!.createdAt, inSameDayAs: message.createdAt)
                                let firstInRun = showDayDivider || !isSameRun(prevMessage, message)
                                let lastInRun = nextMessage == nil
                                    || !Calendar.current.isDate(message.createdAt, inSameDayAs: nextMessage!.createdAt)
                                    || !isSameRun(message, nextMessage)

                                if showDayDivider {
                                    DayDividerView(date: message.createdAt, l10n: l)
                                        .padding(.top, index == 0 ? 4 : 14)
                                        .padding(.bottom, 10)
                                }

                                let rewindRowId: Int? = {
                                    guard canRewindMessages,
                                          case .ready(let rowId, _) = HermesRewindHelper.targetRow(for: message) else {
                                        return nil
                                    }
                                    return rowId
                                }()

                                MessageBubbleRow(
                                    store: store,
                                    message: message,
                                    bot: bot,
                                    isFirstInRun: firstInRun,
                                    isLastInRun: lastInRun,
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
                                .padding(.top, firstInRun ? (showDayDivider ? 0 : 12) : 3)
                                .id(message.id)
                            }

                            // Inline approval & clarify cards
                            ForEach(pendingApprovals) { approval in
                                ApprovalCardView(approval: approval, l10n: l) { decision in
                                    Task { await store.respondToApproval(botId: bot.id, approval: approval, decision: decision) }
                                }
                                .padding(.top, 12)
                                .id("approval-\(approval.id)")
                            }

                            ForEach(pendingClarifies) { clarify in
                                ClarifyCardView(clarify: clarify, l10n: l) { answer in
                                    Task { await store.respondToClarify(botId: bot.id, clarify: clarify, answer: answer) }
                                }
                                .padding(.top, 12)
                                .id("clarify-\(clarify.id)")
                            }

                            Color.clear
                                .frame(height: 16)
                                .id("chat-bottom-anchor")
                                .onAppear { isNearBottom = true }
                                .onDisappear { isNearBottom = false }
                        }
                        .frame(maxWidth: maxContentWidth, alignment: .leading)
                        .padding(.leading, 24)
                        .padding(.trailing, showTimelineRail && timelineAnchors.count >= 2 ? 36 : 24)
                        .padding(.top, 8)
                        .padding(.bottom, 12)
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

                // Floating Jump-to-Latest circular button (matches MessageList.tsx)
                if !isNearBottom {
                    Button {
                        isNearBottom = true
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                        }
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(HermesTheme.ink)
                            .frame(width: 32, height: 32)
                            .background(HermesTheme.composer, in: Circle())
                            .overlay(Circle().stroke(HermesTheme.ring, lineWidth: 0.5))
                            .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, showTimelineRail && timelineAnchors.count >= 2 ? 30 : 20)
                    .padding(.bottom, 12)
                    .help(l.t("回到底部", "Jump to bottom"))
                    .transition(.opacity.combined(with: .scale(scale: 0.92)))
                }
            }
            .onAppear {
                prevFirstMessageId = messages.first?.id
                prevLastMessageId = messages.last?.id
                isNearBottom = true
                proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
            }
            .onChange(of: currentScope) { _, _ in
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
                if firstId != prevFirstMessageId && lastId == prevLastMessageId && prevLastMessageId != nil {
                    return
                }
                let userJustSent = messages.last?.role == .user
                    || (messages.count >= 2 && messages.last?.delivery == .streaming && messages[messages.count - 2].role == .user)
                if isNearBottom || userJustSent || prevLastMessageId == nil {
                    isNearBottom = true
                    withAnimation(.easeOut(duration: 0.16)) {
                        proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                    }
                }
            }
            .onChange(of: messages.last?.text.count ?? 0) { _, _ in
                if isNearBottom {
                    proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                }
            }
        }
    }

    // MARK: - Empty & Syncing States (ConversationIntro 1:1)

    @ViewBuilder
    private func syncingEmptyState(l: L10n) -> some View {
        VStack(spacing: 12) {
            Spacer()
            HermesFaceView(
                avatar: bot.avatar,
                state: .thinking,
                size: 56,
                animated: true,
                followCursor: false
            )
            HStack(spacing: 7) {
                ProgressView().controlSize(.small)
                Text(l.t("正在同步会话历史…", "Syncing conversation history…"))
                    .font(.system(size: 13))
                    .foregroundStyle(HermesTheme.inkMuted)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private func emptyState(l: L10n) -> some View {
        let starters: [String] = [
            l.t("你能帮我做什么？", "What can you help me with?"),
            l.t("帮我起草一份简短的团队进度更新", "Draft a short status update for the team"),
            l.t("为一个副业项目想五个名字", "Brainstorm five names for a side project")
        ]
        VStack(spacing: 18) {
            Spacer()
            VStack(spacing: 12) {
                Button {
                    avatarEditorBot = bot
                } label: {
                    HermesFaceView(
                        avatar: bot.avatar,
                        state: store.faceState(for: bot),
                        size: 64,
                        animated: true,
                        followCursor: true
                    )
                }
                .buttonStyle(.plain)
                .help(l.t("点击更换造型与配色", "Customize avatar"))

                Text(bot.title)
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(HermesTheme.ink)
            }

            HStack(spacing: 8) {
                ForEach(starters, id: \.self) { prompt in
                    Button {
                        store.sendMessage(botId: bot.id, rawText: prompt)
                    } label: {
                        Text(prompt)
                            .font(.system(size: 13))
                            .foregroundStyle(HermesTheme.ink)
                            .padding(.horizontal, 12)
                            .frame(height: 32)
                            .background(HermesTheme.surface.opacity(0.92), in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(HermesTheme.line, lineWidth: 0.5))
                            .shadow(color: .black.opacity(0.04), radius: 2, y: 1)
                    }
                    .buttonStyle(.plain)
                }
            }
            Spacer()
        }
        .padding(.horizontal, 28)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Floating Pill Composer (Composer.tsx 1:1)

    @ViewBuilder
    private func composerArea(l: L10n) -> some View {
        let shellRadius: CGFloat = composerExpanded ? 18 : 22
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
                        .foregroundStyle(HermesTheme.inkSecondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(HermesTheme.composer, in: Capsule())
                        .overlay(Capsule().stroke(HermesTheme.line, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                }

                if !queuedSends.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Image(systemName: "text.badge.plus")
                                .font(.system(size: 11))
                                .foregroundStyle(HermesTheme.inkMuted)
                            Text(l.t("待发送队列 (\(queuedSends.count))", "Queued (\(queuedSends.count))"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HermesTheme.inkMuted)
                            Spacer()
                        }
                        ForEach(queuedSends) { item in
                            HStack(spacing: 6) {
                                Text(item.text.isEmpty ? l.t("[\(item.attachments.count) 附件]", "[\(item.attachments.count) attachments]") : item.text)
                                    .font(.system(size: 12))
                                    .foregroundStyle(HermesTheme.ink)
                                    .lineLimit(1)
                                Spacer()
                                Button {
                                    store.cancelQueuedSend(botId: bot.id, itemId: item.id)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 12))
                                        .foregroundStyle(HermesTheme.inkMuted)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(HermesTheme.sunken.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }

                if isStreaming {
                    HStack(spacing: 8) {
                        Text(l.t("回复中发送方式", "While replying"))
                            .font(.system(size: 11))
                            .foregroundStyle(HermesTheme.inkMuted)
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
                        .frame(maxWidth: 250)
                        Spacer()
                    }
                    .padding(.horizontal, 4)
                }

                if store.voiceController.isRecording || store.voiceController.isTranscribing || store.voiceController.cachedRetryWAVData != nil {
                    HStack(spacing: 8) {
                        if store.voiceController.isRecording {
                            Circle().fill(HermesTheme.statusError).frame(width: 8, height: 8)
                            Text(store.voiceController.partialTranscript.isEmpty
                                 ? l.t("正在聆听…", "Listening…")
                                 : store.voiceController.partialTranscript)
                                .font(.system(size: 12))
                                .foregroundStyle(HermesTheme.ink)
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
                                .foregroundStyle(HermesTheme.inkSecondary)
                            Spacer()
                        } else if store.voiceController.cachedRetryWAVData != nil {
                            Image(systemName: "waveform.badge.exclamationmark").foregroundStyle(HermesTheme.statusAttention)
                            Text(store.voiceController.errorMessage ?? l.t("语音转写失败", "Voice transcription failed"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(HermesTheme.inkSecondary)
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
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(HermesTheme.accentSoft, in: RoundedRectangle(cornerRadius: 10))
                }

                // Floating pill shell (bg-composer rounded-[22px] / rounded-[18px] ring-ink/10 shadow-composer)
                VStack(alignment: .leading, spacing: 6) {
                    if let quote = pendingQuote {
                        HStack(spacing: 8) {
                            Image(systemName: "arrow.turn.down.right")
                                .font(.system(size: 11))
                                .foregroundStyle(HermesTheme.accent600)
                            Text(quote.snippet)
                                .font(.system(size: 12))
                                .foregroundStyle(HermesTheme.inkSecondary)
                                .lineLimit(2)
                            Spacer()
                            Button {
                                pendingQuote = nil
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 12))
                                    .foregroundStyle(HermesTheme.inkMuted)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(HermesTheme.sunken.opacity(0.65), in: RoundedRectangle(cornerRadius: 10))
                    }

                    if !pendingAttachments.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(pendingAttachments) { att in
                                    ComposerAttachmentChip(attachment: att) {
                                        pendingAttachments.removeAll { $0.id == att.id }
                                    }
                                }
                            }
                            .padding(.horizontal, 4)
                            .padding(.top, 2)
                        }
                    }

                    HStack(alignment: .bottom, spacing: 6) {
                        // Left `+` Session Commands menu (mirrors HermesSessionCommands.tsx)
                        Menu {
                            Button {
                                pickAttachments()
                            } label: {
                                Label(l.t("上传图片或文件", "Upload image or file"), systemImage: "paperclip")
                            }

                            Divider()

                            Button {
                                store.createNewSession(for: bot.id)
                                composerFocusTrigger += 1
                            } label: {
                                Label(l.t("新会话", "New session"), systemImage: "square.and.pencil")
                            }
                            .disabled(store.sessionCreationBlockedReason(for: bot.id) != nil)

                            if account?.authMode == .dashboard {
                                Button {
                                    Task { await store.openMainChat(for: bot.id) }
                                } label: {
                                    Label(l.t("返回主对话", "Return to main chat"), systemImage: "bubble.left.and.bubble.right")
                                }
                                Button {
                                    showModelPicker = true
                                } label: {
                                    Label(l.t("切换模型…", "Switch model…"), systemImage: "cpu")
                                }
                            }

                            Button {
                                Task { await store.refreshSessions(for: bot, refreshActiveMessages: true) }
                            } label: {
                                Label(l.t("同步当前会话", "Sync conversation"), systemImage: "arrow.clockwise")
                            }
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(HermesTheme.inkSecondary)
                                .frame(width: 30, height: 30)
                                .background(HermesTheme.hover, in: Circle())
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .fixedSize()
                        .help(l.t("添加附件或会话命令", "Attachments & session commands"))

                        ZStack(alignment: .topLeading) {
                            if currentDraftText.isEmpty {
                                Text(isStreaming
                                     ? l.t("回复中：输入内容可排队或插话…", "Type to queue or steer…")
                                     : l.t("发消息给 \(bot.title)…", "Message \(bot.title)…"))
                                    .font(.system(size: 14))
                                    .foregroundStyle(HermesTheme.inkFaint)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 6)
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

                        if account?.authMode == .dashboard {
                            Button {
                                store.toggleVoiceInput(botId: bot.id) { text in
                                    let existing = store.draftText(for: bot)
                                    store.setDraftText(existing.isEmpty ? text : "\(existing) \(text)", for: bot)
                                }
                            } label: {
                                Image(systemName: store.voiceController.isRecording ? "mic.fill" : "mic")
                                    .font(.system(size: 14))
                                    .foregroundStyle(store.voiceController.isRecording ? HermesTheme.statusError : HermesTheme.inkSecondary)
                                    .frame(width: 30, height: 30)
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .help(store.voiceController.isRecording ? l.t("停止录音并转写", "Stop & transcribe") : l.t("语音输入", "Voice input"))
                        }

                        // Signature circular ink send/stop button (.composer-action)
                        if isStreaming {
                            if canSend {
                                Button {
                                    submitDraft()
                                } label: {
                                    Image(systemName: store.preferences.busySendMode == .stopAndSend ? "arrow.clockwise" : "arrow.up")
                                        .font(.system(size: 13.5, weight: .semibold))
                                        .foregroundStyle(HermesTheme.main)
                                        .frame(width: 30, height: 30)
                                        .background(HermesTheme.ink, in: Circle())
                                }
                                .buttonStyle(.plain)
                                .help(busySendTooltip(l: l))
                            }
                            Button {
                                store.stopGeneration(botId: bot.id)
                            } label: {
                                Image(systemName: "stop.fill")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(HermesTheme.main)
                                    .frame(width: 30, height: 30)
                                    .background(HermesTheme.ink, in: Circle())
                            }
                            .buttonStyle(.plain)
                            .help(l.t("停止回复", "Stop reply"))
                        } else {
                            Button {
                                submitDraft()
                            } label: {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(canSend ? HermesTheme.main : HermesTheme.inkFaint)
                                    .frame(width: 30, height: 30)
                                    .background(canSend ? HermesTheme.ink : HermesTheme.hover, in: Circle())
                            }
                            .buttonStyle(.plain)
                            .disabled(!canSend)
                            .help(l.t("发送消息 (⏎)", "Send message (⏎)"))
                        }
                    }
                }
                .padding(8)
                .background(HermesTheme.composer, in: RoundedRectangle(cornerRadius: shellRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: shellRadius, style: .continuous)
                        .stroke(HermesTheme.ring, lineWidth: 0.5)
                )
                .shadow(color: .black.opacity(0.06), radius: 8, y: 2)
                .animation(.easeOut(duration: 0.16), value: shellRadius)
            }
            .frame(maxWidth: maxContentWidth)
            .padding(.horizontal, 24)
            .padding(.top, 14)
            .padding(.bottom, 18)
            .frame(maxWidth: .infinity)
        }
        .background(
            LinearGradient(
                colors: [HermesTheme.main.opacity(0.0), HermesTheme.main.opacity(0.92), HermesTheme.main],
                startPoint: .top,
                endPoint: .bottom
            )
        )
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
            pendingAttachments.append(AttachmentItem(
                name: HermesValidation.sanitizeDownloadFilename(url.lastPathComponent),
                mimeType: mime,
                isImage: isImage,
                localPath: url.path,
                byteSize: data.count,
                base64Data: data.base64EncodedString()
            ))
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

// MARK: - Quiet Icon Button

private struct QuietIconButton: View {
    let systemName: String
    let help: String
    let action: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(isHovered ? HermesTheme.ink : HermesTheme.inkSecondary)
                .frame(width: 30, height: 30)
                .background(isHovered ? HermesTheme.hover : Color.clear, in: Circle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help(help)
    }
}

// MARK: - Composer Attachment Chip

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
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            } else {
                Image(systemName: attachment.isImage ? "photo" : "doc.fill")
                    .font(.system(size: 11.5))
                    .foregroundStyle(HermesTheme.inkSecondary)
            }
            Text(attachment.name)
                .font(.system(size: 11.5))
                .foregroundStyle(HermesTheme.ink)
                .lineLimit(1)
                .frame(maxWidth: 140, alignment: .leading)
            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(HermesTheme.inkMuted)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(HermesTheme.sunken.opacity(0.8), in: RoundedRectangle(cornerRadius: 9))
    }
}

// MARK: - Day Divider (matches MessageList.tsx formatDayLabel)

private struct DayDividerView: View {
    let date: Date
    let l10n: L10n

    var body: some View {
        HStack {
            Spacer()
            Text(RelativeTimeFormatter.dayDivider(date, l10n: l10n))
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(HermesTheme.inkMuted)
                .padding(.horizontal, 10)
                .padding(.vertical, 3)
            Spacer()
        }
    }
}

// MARK: - 1:1 Electron MessageBubble (Grouped Runs, #1C1C1C User / #EFEFEF Assistant, Tail Corners)

private struct MessageBubbleRow: View {
    @Bindable var store: WorkspaceStore
    let message: ChatMessage
    let bot: BotProfile
    let isFirstInRun: Bool
    let isLastInRun: Bool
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

    private var userBubbleBackground: Color {
        switch bubbleStyle {
        case .classic: return HermesTheme.bubbleUser
        case .ocean: return Color(red: 0.08, green: 0.45, blue: 0.85)
        case .graphite: return Color(red: 0.24, green: 0.25, blue: 0.28)
        case .forest: return Color(red: 0.14, green: 0.55, blue: 0.38)
        }
    }

    private var bubbleShape: BubbleTailShape {
        let grouped = !isFirstInRun || !isLastInRun
        if isUser {
            return BubbleTailShape(
                topLeading: 18,
                topTrailing: 18,
                bottomLeading: 18,
                bottomTrailing: grouped ? 6 : 18
            )
        } else {
            return BubbleTailShape(
                topLeading: 18,
                topTrailing: 18,
                bottomLeading: grouped ? 6 : 18,
                bottomTrailing: 18
            )
        }
    }

    var body: some View {
        let speaking = !isUser && store.speechController.isActive(for: message.id)
        let hasDeliveryNotice = message.delivery == .failed || message.delivery == .noReply || message.delivery == .queued || message.delivery == .sending || message.isSteer
        let showFooter = (isLastInRun || hasDeliveryNotice || speaking) && message.delivery != .streaming

        VStack(alignment: isUser ? .trailing : .leading, spacing: 4) {
            if let quote = message.replyQuote {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.turn.down.right")
                        .font(.system(size: 10.5))
                        .foregroundStyle(HermesTheme.accent600)
                    Text(quote.snippet)
                        .font(.system(size: 11.5))
                        .foregroundStyle(HermesTheme.inkSecondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(HermesTheme.sunken.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(HermesTheme.line, lineWidth: 0.5))
                .frame(maxWidth: 460, alignment: isUser ? .trailing : .leading)
            }

            // Collapsible reasoning & tool progress (above assistant bubble)
            if let reasoning = message.reasoning, !reasoning.isEmpty {
                DisclosureGroup(isExpanded: $showReasoning) {
                    Text(reasoning)
                        .font(.system(size: 12))
                        .foregroundStyle(HermesTheme.inkSecondary)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 4)
                } label: {
                    Label(l10n.t("思考过程", "Reasoning"), systemImage: "sparkles")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(HermesTheme.inkMuted)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: 680, alignment: .leading)
                .background(HermesTheme.sunken.opacity(0.55), in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(HermesTheme.line, lineWidth: 0.5))
            }

            if !message.tools.isEmpty {
                DisclosureGroup(isExpanded: $showTools) {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(message.tools) { tool in
                            HStack(alignment: .top, spacing: 7) {
                                toolStatusIcon(tool.status).padding(.top, 2)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(tool.name)
                                        .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                        .foregroundStyle(HermesTheme.ink)
                                    if let summary = tool.summary, !summary.isEmpty {
                                        Text(summary)
                                            .font(.system(size: 11))
                                            .foregroundStyle(HermesTheme.inkMuted)
                                            .lineLimit(2)
                                    }
                                }
                                Spacer(minLength: 0)
                            }
                        }
                    }
                    .padding(.top, 5)
                } label: {
                    HStack(spacing: 6) {
                        let hasRunning = message.tools.contains(where: { $0.status == .running })
                        if hasRunning {
                            ProgressView().controlSize(.mini).scaleEffect(0.72)
                        } else {
                            Image(systemName: "wrench.and.screwdriver")
                                .font(.system(size: 10.5))
                                .foregroundStyle(HermesTheme.inkMuted)
                        }
                        Text(hasRunning
                             ? l10n.t("正在调用工具 (\(message.tools.count))", "Running tools (\(message.tools.count))")
                             : l10n.t("已调用 \(message.tools.count) 个工具", "Used \(message.tools.count) tools"))
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(HermesTheme.inkMuted)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: 680, alignment: .leading)
                .background(HermesTheme.sunken.opacity(0.55), in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(HermesTheme.line, lineWidth: 0.5))
            }

            // Attachments / images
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

            // Main Bubble (1:1 parity with MessageBubble.tsx lines 842-886)
            HStack(spacing: 0) {
                if isUser {
                    Spacer(minLength: 64)
                }

                Group {
                    if isUser {
                        if !message.text.isEmpty {
                            HermesMarkdownView(text: message.text, isUserBubble: true)
                                .foregroundStyle(message.delivery == .failed ? HermesTheme.ink : HermesTheme.bubbleUserInk)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(message.delivery == .failed ? HermesTheme.statusError.opacity(0.1) : userBubbleBackground, in: bubbleShape)
                                .overlay(
                                    bubbleShape.stroke(message.delivery == .failed ? HermesTheme.statusError.opacity(0.3) : Color.clear, lineWidth: 1)
                                )
                        }
                    } else if message.text.isEmpty && message.delivery == .streaming {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(activityText ?? l10n.t("思考中…", "Thinking…"))
                                .font(.system(size: 13))
                                .foregroundStyle(HermesTheme.inkMuted)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(HermesTheme.bubble, in: bubbleShape)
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
                        .foregroundStyle(HermesTheme.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(HermesTheme.bubble, in: bubbleShape)
                    }
                }
                .frame(maxWidth: isUser ? 580 : 690, alignment: isUser ? .trailing : .leading)

                if !isUser {
                    Spacer(minLength: 36)
                }
            }

            // Error / Retry inline notice
            if let err = message.errorDetail, !err.isEmpty {
                HStack(spacing: 8) {
                    Label(err, systemImage: "exclamationmark.circle.fill")
                        .font(.system(size: 11.5))
                        .foregroundStyle(HermesTheme.statusErrorInk)
                    if let onRetry {
                        Button(l10n.t("重试", "Retry")) { onRetry() }
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(HermesTheme.ink)
                            .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 4)
            } else if let onRetry, (message.delivery == .failed || message.delivery == .noReply) {
                Button(l10n.t("重试发送", "Retry")) { onRetry() }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(HermesTheme.statusAttentionInk)
                    .buttonStyle(.plain)
                    .padding(.horizontal, 4)
            }

            // Quiet footer (h-5, hover-revealed unless notice/speaking — matches MessageBubble.tsx:894-951)
            if showFooter {
                let footerVisible = isHovered || copied || speaking || hasDeliveryNotice
                HStack(spacing: 8) {
                    Text(message.createdAt.formatted(date: .omitted, time: .shortened))
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(HermesTheme.inkMuted)

                    if isUser && message.delivery == .sent {
                        Image(systemName: "checkmark")
                            .font(.system(size: 9.5, weight: .medium))
                            .foregroundStyle(HermesTheme.inkMuted)
                    } else if message.delivery == .queued {
                        Text(l10n.t("排队发送中…", "Queued…"))
                            .font(.system(size: 11))
                            .foregroundStyle(HermesTheme.inkMuted)
                    }
                    if message.isSteer {
                        Text("Steer")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(HermesTheme.inkMuted)
                    }

                    if !message.text.isEmpty {
                        Button {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(message.text, forType: .string)
                            copied = true
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
                        } label: {
                            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 10.5))
                                .foregroundStyle(copied ? HermesTheme.statusOnline : HermesTheme.inkMuted)
                        }
                        .buttonStyle(.plain)
                        .help(l10n.t("复制消息", "Copy"))

                        Menu {
                            Button(l10n.t("复制消息", "Copy")) {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(message.text, forType: .string)
                            }
                            if let onQuote {
                                Button(l10n.t("引用回复", "Quote reply")) { onQuote() }
                            }
                            if !isUser && store.account(for: bot)?.authMode == .dashboard {
                                Button(speaking ? l10n.t("停止朗读", "Stop speaking") : l10n.t("朗读", "Read aloud")) {
                                    store.toggleSpeakMessage(botId: bot.id, message: message)
                                }
                            }
                            if let onRewind {
                                Divider()
                                Button(l10n.t("回退到此处", "Rewind here"), role: .destructive) { onRewind() }
                            }
                        } label: {
                            Image(systemName: "ellipsis")
                                .font(.system(size: 11))
                                .foregroundStyle(HermesTheme.inkMuted)
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        .fixedSize()
                    }
                }
                .padding(.horizontal, 6)
                .frame(height: 18)
                .opacity(footerVisible ? 1 : 0)
                .animation(.easeOut(duration: 0.14), value: footerVisible)
            }
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
        .padding(.vertical, isHighlighted ? 4 : 0)
        .background(isHighlighted ? HermesTheme.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 12))
        .onHover { isHovered = $0 }
        .contextMenu {
            if !message.text.isEmpty {
                Button(l10n.t("复制消息", "Copy")) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(message.text, forType: .string)
                }
            }
            if let onQuote {
                Button(l10n.t("引用回复", "Quote reply")) { onQuote() }
            }
            if !isUser && !message.text.isEmpty && store.account(for: bot)?.authMode == .dashboard {
                Button(speaking ? l10n.t("停止朗读", "Stop speaking") : l10n.t("朗读", "Read aloud")) {
                    store.toggleSpeakMessage(botId: bot.id, message: message)
                }
            }
            if let onRetry {
                Button(l10n.t("重试发送", "Retry")) { onRetry() }
            }
            if let onRewind {
                Divider()
                Button(l10n.t("回退到此处", "Rewind here"), role: .destructive) { onRewind() }
            }
        }
    }

    @ViewBuilder
    private func toolStatusIcon(_ status: ToolStatus) -> some View {
        switch status {
        case .running:
            ProgressView().controlSize(.mini).scaleEffect(0.72)
        case .completed:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 11))
                .foregroundStyle(HermesTheme.statusOnline)
        case .errored:
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 11))
                .foregroundStyle(HermesTheme.statusError)
        case .unknown:
            Image(systemName: "wrench")
                .font(.system(size: 10.5))
                .foregroundStyle(HermesTheme.inkMuted)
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
                    .foregroundStyle(HermesTheme.statusAttention)
                Text(l10n.t("需要审批：\(approval.toolName)", "Approval Required: \(approval.toolName)"))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(HermesTheme.ink)
                Spacer()
                if let risk = approval.riskLevel {
                    Text(risk.uppercased())
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(HermesTheme.statusAttention.opacity(0.18), in: Capsule())
                        .foregroundStyle(HermesTheme.statusAttentionInk)
                }
            }

            if let desc = approval.description, !desc.isEmpty {
                Text(desc)
                    .font(.system(size: 12))
                    .foregroundStyle(HermesTheme.inkSecondary)
            }

            if !approval.command.isEmpty {
                Text(approval.command)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(HermesTheme.ink)
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(HermesTheme.main, in: RoundedRectangle(cornerRadius: 8))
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
        .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(HermesTheme.statusAttention.opacity(0.35), lineWidth: 1))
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
                .foregroundStyle(HermesTheme.accent600)

            Text(clarify.question)
                .font(.system(size: 13))
                .foregroundStyle(HermesTheme.ink)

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
        .background(HermesTheme.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(HermesTheme.accent600.opacity(0.3), lineWidth: 1))
    }
}
