import AppKit
import HermesCore
import SwiftUI

// MARK: - 6B.1 Skills & Skills Hub Pane

struct SkillsAndHubPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardSkillsToolsMCPGatewayProtocol

    enum SubTab: String, CaseIterable, Identifiable {
        case installed
        case hub
        var id: String { rawValue }
    }

    @State private var subTab: SubTab = .installed
    @State private var skills: [GatewaySkillItem] = []
    @State private var searchQuery = ""
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    // Skill editor / creator sheets
    @State private var editingSkill: SkillContentView?
    @State private var editorDraftContent = ""
    @State private var savingSkill = false
    @State private var showCreateSheet = false
    @State private var newSkillName = ""
    @State private var newSkillCategory = ""
    @State private var newSkillContent = "# Skill Title\n\nDescribe when and how the agent should use this skill.\n"

    // Skills Hub state
    @State private var hubSources: SkillHubSourcesView?
    @State private var officialSkills: [OfficialSkillInfo] = []
    @State private var hubQuery = ""
    @State private var hubSelectedSource = ""
    @State private var hubSearchResult: SkillHubSearchView?
    @State private var hubUpdates: [SkillHubUpdateItem] = []
    @State private var hubLoading = false
    @State private var previewItem: SkillHubPreview?
    @State private var scanResult: SkillHubScanResult?

    // Action status polling
    @State private var activeActionName: String?
    @State private var activeActionId: String?
    @State private var actionStatus: GatewayActionStatus?
    @State private var actionPollTask: Task<Void, Never>?

    private var filteredSkills: [GatewaySkillItem] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return skills }
        return skills.filter {
            $0.name.lowercased().contains(q)
                || $0.description.lowercased().contains(q)
                || $0.category.lowercased().contains(q)
        }
    }

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("Skills 与 Skills Hub", "Skills & Skills Hub"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Picker("", selection: $subTab) {
                    Text(l.t("已安装 Skills", "Installed")).tag(SubTab.installed)
                    Text(l.t("Skills Hub 市场", "Skills Hub")).tag(SubTab.hub)
                }
                .pickerStyle(.segmented)
                .frame(width: 240)
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)

            if let errorMessage {
                Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.red)
                    .padding(.horizontal, 16)
            }
            if let statusMessage {
                Label(statusMessage, systemImage: "checkmark.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.green)
                    .padding(.horizontal, 16)
            }

            if let actionStatus {
                actionStatusBanner(actionStatus, l: l)
                    .padding(.horizontal, 16)
            }

            if subTab == .installed {
                installedSkillsBody(l: l)
            } else {
                skillsHubBody(l: l)
            }
        }
        .task {
            await loadSkills(force: false)
        }
        .onChange(of: subTab) { _, next in
            if next == .hub && hubSources == nil {
                Task { await loadHubOverview() }
            }
        }
        .onDisappear {
            actionPollTask?.cancel()
            actionPollTask = nil
        }
        .sheet(item: Binding(
            get: { editingSkill.map { IdentifiableSkillContent(view: $0) } },
            set: { if $0 == nil { editingSkill = nil } }
        )) { item in
            skillEditorSheet(skill: item.view, l: l)
        }
        .sheet(isPresented: $showCreateSheet) {
            createSkillSheet(l: l)
        }
        .sheet(item: Binding(
            get: { previewItem.map { IdentifiableHubPreview(view: $0) } },
            set: { if $0 == nil { previewItem = nil } }
        )) { item in
            hubPreviewSheet(preview: item.view, l: l)
        }
        .sheet(item: Binding(
            get: { scanResult.map { IdentifiableHubScan(view: $0) } },
            set: { if $0 == nil { scanResult = nil } }
        )) { item in
            hubScanSheet(scan: item.view, l: l)
        }
    }

    @ViewBuilder
    private func actionStatusBanner(_ status: GatewayActionStatus, l: L10n) -> some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    if status.running {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: (status.exitCode ?? 0) == 0 ? "checkmark.circle.fill" : "xmark.circle.fill")
                            .foregroundStyle((status.exitCode ?? 0) == 0 ? .green : .red)
                    }
                    Text("\(status.name) · \(status.running ? l.t("执行中…", "Running…") : l.t("已结束 (exit \(status.exitCode ?? 0))", "Finished (exit \(status.exitCode ?? 0))"))")
                        .font(.system(size: 12, weight: .medium))
                    Spacer()
                    if !status.running {
                        Button(l.t("关闭", "Dismiss")) {
                            self.actionStatus = nil
                            self.activeActionName = nil
                            self.activeActionId = nil
                        }
                        .controlSize(.mini)
                    }
                }
                if !status.lines.isEmpty {
                    ScrollView {
                        Text(status.lines.suffix(20).joined(separator: "\n"))
                            .font(.system(size: 10.5, design: .monospaced))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    .frame(maxHeight: 90)
                }
            }
            .padding(4)
        }
    }

    @ViewBuilder
    private func installedSkillsBody(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TextField(l.t("搜索 Skill 名称、分类或描述…", "Search skills…"), text: $searchQuery)
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.small)
                Button {
                    showCreateSheet = true
                } label: {
                    Label(l.t("新建 Skill", "New Skill"), systemImage: "plus")
                }
                .controlSize(.small)
                Button {
                    Task { await loadSkills(force: true) }
                } label: {
                    Label(l.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(loading)
            }
            .padding(.horizontal, 16)

            if loading && skills.isEmpty {
                HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 30)
            } else if filteredSkills.isEmpty {
                Text(l.t("暂无匹配的 Skill。", "No matching skills."))
                    .foregroundStyle(.secondary)
                    .padding(16)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        ForEach(filteredSkills) { skill in
                            GroupBox {
                                HStack(alignment: .top, spacing: 10) {
                                    Toggle("", isOn: Binding(
                                        get: { skill.enabled },
                                        set: { nextVal in
                                            Task { await toggleSkill(skill, enabled: nextVal) }
                                        }
                                    ))
                                    .labelsHidden()
                                    .toggleStyle(.switch)
                                    .controlSize(.small)

                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack(spacing: 6) {
                                            Text(skill.name)
                                                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                            if !skill.category.isEmpty {
                                                Text(skill.category)
                                                    .font(.system(size: 10.5))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1)
                                                    .background(Color.accentColor.opacity(0.12))
                                                    .clipShape(Capsule())
                                            }
                                            if skill.locked {
                                                Label(l.t("已锁定", "Locked"), systemImage: "lock.fill")
                                                    .font(.system(size: 10.5))
                                                    .foregroundStyle(.orange)
                                            }
                                        }
                                        if !skill.description.isEmpty {
                                            Text(skill.description)
                                                .font(.system(size: 11.5))
                                                .foregroundStyle(.secondary)
                                                .lineLimit(2)
                                        }
                                    }

                                    Spacer()

                                    HStack(spacing: 6) {
                                        Button {
                                            Task { await openEditor(for: skill) }
                                        } label: {
                                            Label(l.t("编辑", "Edit"), systemImage: "square.and.pencil")
                                        }
                                        .controlSize(.small)

                                        Button {
                                            Task { await toggleLock(skill) }
                                        } label: {
                                            Image(systemName: skill.locked ? "lock.open" : "lock")
                                        }
                                        .controlSize(.small)
                                        .help(skill.locked ? l.t("解锁 Skill", "Unlock Skill") : l.t("锁定 Skill", "Lock Skill"))

                                        Button(role: .destructive) {
                                            Task { await uninstallSkill(name: skill.name) }
                                        } label: {
                                            Image(systemName: "trash")
                                        }
                                        .controlSize(.small)
                                        .disabled(skill.locked)
                                    }
                                }
                                .padding(4)
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 16)
                }
            }
        }
    }

    @ViewBuilder
    private func skillsHubBody(l: L10n) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    TextField(l.t("搜索 Skills Hub（如 git、docker、pdf）…", "Search Skills Hub…"), text: $hubQuery)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                        .onSubmit { Task { await runHubSearch() } }

                    if let sources = hubSources?.sources, !sources.isEmpty {
                        Picker("", selection: $hubSelectedSource) {
                            Text(l.t("全部来源", "All Sources")).tag("")
                            ForEach(sources) { src in
                                Text(src.label).tag(src.id)
                            }
                        }
                        .labelsHidden()
                        .frame(width: 130)
                        .controlSize(.small)
                    }

                    Button(l.t("搜索", "Search")) {
                        Task { await runHubSearch() }
                    }
                    .controlSize(.small)
                    .disabled(hubLoading || hubQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                    Button(l.t("检查更新", "Check Updates")) {
                        Task { await checkHubUpdates() }
                    }
                    .controlSize(.small)
                    .disabled(hubLoading)

                    if !hubUpdates.isEmpty {
                        Button(l.t("全部更新 (\(hubUpdates.count))", "Update All (\(hubUpdates.count))")) {
                            Task { await updateAllHubSkills() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                }

                if let sources = hubSources?.sources, !sources.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(sources) { src in
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(src.available == false ? Color.red : (src.rateLimited == true ? Color.orange : Color.green))
                                    .frame(width: 6, height: 6)
                                Text(src.label)
                                    .font(.system(size: 11))
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color.primary.opacity(0.05))
                            .clipShape(Capsule())
                        }
                    }
                }

                if let search = hubSearchResult {
                    GroupBox(l.t("搜索结果 (\(search.results.count))", "Search Results (\(search.results.count))")) {
                        if search.results.isEmpty {
                            Text(l.t("没有找到匹配的技能。", "No matching skills found."))
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .padding(8)
                        } else {
                            VStack(alignment: .leading, spacing: 8) {
                                ForEach(search.results) { item in
                                    hubItemRow(item, isInstalled: search.installed[item.identifier] != nil || search.installed[item.name] != nil, l: l)
                                    Divider()
                                }
                            }
                            .padding(4)
                        }
                    }
                }

                if !officialSkills.isEmpty {
                    GroupBox(l.t("官方推荐 Skills (\(officialSkills.count))", "Official Skills (\(officialSkills.count))")) {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(officialSkills.prefix(40)) { entry in
                                hubItemRow(entry.item, isInstalled: entry.installed, l: l)
                                Divider()
                            }
                        }
                        .padding(4)
                    }
                } else if hubLoading {
                    HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 20)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func hubItemRow(_ item: SkillHubItem, isInstalled: Bool, l: L10n) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(item.name)
                        .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                    Text(item.trustLevel)
                        .font(.system(size: 10))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(item.trustLevel == "official" ? Color.green.opacity(0.15) : Color.secondary.opacity(0.15))
                        .clipShape(Capsule())
                    if !item.source.isEmpty {
                        Text(item.source)
                            .font(.system(size: 10))
                            .foregroundStyle(.secondary)
                    }
                }
                if !item.description.isEmpty {
                    Text(item.description)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            Spacer()
            HStack(spacing: 6) {
                Button(l.t("预览", "Preview")) {
                    Task { await previewHubItem(item.identifier) }
                }
                .controlSize(.small)
                Button(l.t("安全扫描", "Scan")) {
                    Task { await scanHubItem(item.identifier) }
                }
                .controlSize(.small)
                if isInstalled {
                    Text(l.t("已安装", "Installed"))
                        .font(.system(size: 11))
                        .foregroundStyle(.green)
                } else {
                    Button(l.t("安装", "Install")) {
                        Task { await installHubItem(item.identifier) }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
            }
        }
    }

    @ViewBuilder
    private func skillEditorSheet(skill: SkillContentView, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("\(l.t("编辑 Skill", "Edit Skill")): \(skill.name)")
                    .font(.system(size: 14, weight: .semibold))
                Spacer()
                if let path = skill.path {
                    Text(path)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }
            TextEditor(text: $editorDraftContent)
                .font(.system(size: 12, design: .monospaced))
                .frame(minHeight: 340)
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { editingSkill = nil }
                Button(l.t("保存 SKILL.md", "Save SKILL.md")) {
                    Task { await saveEditedSkill(name: skill.name) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(savingSkill)
            }
        }
        .padding(16)
        .frame(width: 680, height: 460)
    }

    @ViewBuilder
    private func createSkillSheet(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(l.t("新建 Skill", "Create Skill"))
                .font(.system(size: 14, weight: .semibold))
            HStack(spacing: 10) {
                TextField(l.t("Skill 名称（如 my-skill）", "Skill name (e.g. my-skill)"), text: $newSkillName)
                    .textFieldStyle(.roundedBorder)
                TextField(l.t("分类（可选，如 ops）", "Category (optional)"), text: $newSkillCategory)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 180)
            }
            TextEditor(text: $newSkillContent)
                .font(.system(size: 12, design: .monospaced))
                .frame(minHeight: 280)
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { showCreateSheet = false }
                Button(l.t("创建", "Create")) {
                    Task { await createNewSkill() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(savingSkill || newSkillName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(16)
        .frame(width: 640, height: 440)
    }

    @ViewBuilder
    private func hubPreviewSheet(preview: SkillHubPreview, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(preview.item.name)
                    .font(.system(size: 15, weight: .semibold, design: .monospaced))
                Spacer()
                Button(l.t("关闭", "Close")) { previewItem = nil }
            }
            if !preview.files.isEmpty {
                Text("\(l.t("文件", "Files")): \(preview.files.joined(separator: ", "))")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
            }
            ScrollView {
                Text(preview.skillMd.isEmpty ? l.t("（无 SKILL.md 内容）", "(Empty SKILL.md)") : preview.skillMd)
                    .font(.system(size: 12, design: .monospaced))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .padding(8)
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 6))
        }
        .padding(16)
        .frame(width: 660, height: 480)
    }

    @ViewBuilder
    private func hubScanSheet(scan: SkillHubScanResult, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("\(l.t("安全扫描", "Security Scan")): \(scan.name)")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Text(scan.policy.rawValue.uppercased())
                    .font(.system(size: 11, weight: .bold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background(scan.policy == .allow ? Color.green.opacity(0.18) : (scan.policy == .ask ? Color.orange.opacity(0.18) : Color.red.opacity(0.18)))
                    .clipShape(Capsule())
                Button(l.t("关闭", "Close")) { scanResult = nil }
            }
            if !scan.summary.isEmpty {
                Text(scan.summary)
                    .font(.system(size: 12))
            }
            if let reason = scan.policyReason, !reason.isEmpty {
                Text(reason)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
            }
            if let tier1 = scan.tier1 {
                Text("Tier-1: \(tier1.passed ? l.t("通过", "Passed") : l.t("未通过", "Failed")) (\(tier1.findings.count))")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(tier1.passed ? .green : .red)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    if scan.findings.isEmpty {
                        Text(l.t("未发现安全风险项。", "No security findings."))
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(scan.findings) { f in
                            VStack(alignment: .leading, spacing: 2) {
                                Text("[\(f.severity)] \(f.category) · \(f.file)\(f.line.map { ":\($0)" } ?? "")")
                                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                Text(f.description)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                            }
                            .padding(6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.primary.opacity(0.04))
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                    }
                }
            }
        }
        .padding(16)
        .frame(width: 620, height: 420)
    }

    // MARK: - Actions with GatewaySettingsCache Fencing

    private func loadSkills(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: [GatewaySkillItem], needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .skills,
            loginVersion: loginVersion
        ) {
            skills = cached.value
            if !cached.needsRevalidate { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .skills, loginVersion: loginVersion)
        do {
            let fetched = try await client.listSkills(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(fetched, fence: fence) {
                skills = fetched
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func toggleSkill(_ skill: GatewaySkillItem, enabled: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        let previous = skills
        var optimistic = skills
        if let idx = optimistic.firstIndex(where: { $0.name == skill.name }) {
            optimistic[idx].enabled = enabled
        }
        skills = optimistic
        let fence = store.gatewaySettingsCache.beginWrite(
            accountId: account.id,
            section: .skills,
            loginVersion: loginVersion,
            optimisticValue: optimistic
        )
        errorMessage = nil
        do {
            try await client.toggleSkill(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: skill.name, enabled: enabled, proxy: account.proxy)
            _ = store.gatewaySettingsCache.completeWrite(optimistic, fence: fence)
        } catch {
            if store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence) {
                skills = previous
            }
            errorMessage = error.localizedDescription
        }
    }

    private func openEditor(for skill: GatewaySkillItem) async {
        errorMessage = nil
        do {
            let view = try await client.getSkillContent(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: skill.name, proxy: account.proxy)
            editorDraftContent = view.content
            editingSkill = view
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveEditedSkill(name: String) async {
        savingSkill = true
        errorMessage = nil
        do {
            try await client.saveSkillContent(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: name, content: editorDraftContent, proxy: account.proxy)
            editingSkill = nil
            statusMessage = store.l10n.t("Skill 已保存", "Skill saved")
            await loadSkills(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        savingSkill = false
    }

    private func createNewSkill() async {
        savingSkill = true
        errorMessage = nil
        do {
            try await client.createSkill(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                name: newSkillName,
                content: newSkillContent,
                category: newSkillCategory.isEmpty ? nil : newSkillCategory,
                proxy: account.proxy
            )
            showCreateSheet = false
            newSkillName = ""
            newSkillCategory = ""
            statusMessage = store.l10n.t("Skill 已创建", "Skill created")
            await loadSkills(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        savingSkill = false
    }

    private func toggleLock(_ skill: GatewaySkillItem) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        let previous = skills
        let nextLocked = !skill.locked
        var optimistic = skills
        if let idx = optimistic.firstIndex(where: { $0.name == skill.name }) {
            optimistic[idx].locked = nextLocked
        }
        skills = optimistic
        let fence = store.gatewaySettingsCache.beginWrite(accountId: account.id, section: .skills, loginVersion: loginVersion, optimisticValue: optimistic)
        errorMessage = nil
        do {
            try await client.lockSkill(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: skill.name, locked: nextLocked, proxy: account.proxy)
            _ = store.gatewaySettingsCache.completeWrite(optimistic, fence: fence)
        } catch {
            if store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence) {
                skills = previous
            }
            errorMessage = error.localizedDescription
        }
    }

    private func loadHubOverview() async {
        hubLoading = true
        errorMessage = nil
        do {
            async let srcTask = client.listSkillHubSources(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            async let officialTask = client.listOfficialSkills(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            hubSources = try await srcTask
            officialSkills = (try? await officialTask) ?? []
        } catch {
            errorMessage = error.localizedDescription
        }
        hubLoading = false
    }

    private func runHubSearch() async {
        hubLoading = true
        errorMessage = nil
        do {
            hubSearchResult = try await client.searchSkillHub(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                query: hubQuery.trimmingCharacters(in: .whitespacesAndNewlines),
                source: hubSelectedSource.isEmpty ? nil : hubSelectedSource,
                limit: 30,
                proxy: account.proxy
            )
        } catch {
            errorMessage = error.localizedDescription
        }
        hubLoading = false
    }

    private func previewHubItem(_ identifier: String) async {
        errorMessage = nil
        do {
            previewItem = try await client.previewSkillHub(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, identifier: identifier, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func scanHubItem(_ identifier: String) async {
        errorMessage = nil
        do {
            scanResult = try await client.scanSkillHub(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, identifier: identifier, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func installHubItem(_ identifier: String) async {
        errorMessage = nil
        do {
            let spawn = try await client.installSkillHub(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, identifier: identifier, proxy: account.proxy)
            startActionPolling(name: spawn.name, actionId: spawn.actionId)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func uninstallSkill(name: String) async {
        errorMessage = nil
        do {
            let spawn = try await client.uninstallSkillHub(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: name, proxy: account.proxy)
            startActionPolling(name: spawn.name, actionId: spawn.actionId)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func checkHubUpdates() async {
        hubLoading = true
        errorMessage = nil
        do {
            hubUpdates = try await client.listSkillHubUpdates(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if hubUpdates.isEmpty {
                statusMessage = store.l10n.t("所有已安装 Skills 均为最新版本。", "All installed skills are up to date.")
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        hubLoading = false
    }

    private func updateAllHubSkills() async {
        errorMessage = nil
        do {
            let spawn = try await client.updateSkillHub(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            startActionPolling(name: spawn.name, actionId: spawn.actionId)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func startActionPolling(name: String, actionId: String?) {
        actionPollTask?.cancel()
        activeActionName = name
        activeActionId = actionId
        actionPollTask = Task {
            for _ in 0..<120 {
                guard !Task.isCancelled else { return }
                do {
                    let st = try await client.getGatewayActionStatus(
                        accountId: account.id,
                        baseURL: account.baseURL,
                        name: name,
                        lines: 80,
                        actionId: actionId,
                        proxy: account.proxy
                    )
                    actionStatus = st
                    if !st.running {
                        await loadSkills(force: true)
                        return
                    }
                } catch {
                    errorMessage = error.localizedDescription
                    return
                }
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
    }
}

private struct IdentifiableSkillContent: Identifiable {
    let view: SkillContentView
    var id: String { view.name }
}

private struct IdentifiableHubPreview: Identifiable {
    let view: SkillHubPreview
    var id: String { view.item.identifier }
}

private struct IdentifiableHubScan: Identifiable {
    let view: SkillHubScanResult
    var id: String { view.identifier }
}

// MARK: - 6B.2 Toolsets, Terminal Backends & Computer Use Pane

struct ToolsetsAndTerminalPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardSkillsToolsMCPGatewayProtocol

    @State private var toolsets: [GatewayToolsetItem] = []
    @State private var terminalView: TerminalBackendsView?
    @State private var computerUse: ComputerUseStatus?
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?
    @State private var inspectingToolset: GatewayToolsetItem?

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(l.t("工具集、终端后端与 Computer Use", "Toolsets, Terminal Backends & Computer Use"))
                        .font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button {
                        Task { await loadAll(force: true) }
                    } label: {
                        Label(l.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                    }
                    .controlSize(.small)
                    .disabled(loading)
                }

                if let errorMessage {
                    Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.red)
                }
                if let statusMessage {
                    Label(statusMessage, systemImage: "checkmark.circle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.green)
                }

                // Toolsets list
                GroupBox(l.t("网关工具集 (\(toolsets.count))", "Gateway Toolsets (\(toolsets.count))")) {
                    if loading && toolsets.isEmpty {
                        HStack { Spacer(); ProgressView(); Spacer() }.padding(12)
                    } else if toolsets.isEmpty {
                        Text(l.t("暂无可用工具集。", "No toolsets returned by gateway."))
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .padding(8)
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(toolsets) { ts in
                                HStack(alignment: .top, spacing: 10) {
                                    Toggle("", isOn: Binding(
                                        get: { ts.enabled },
                                        set: { nextVal in
                                            Task { await toggleToolset(ts, enabled: nextVal) }
                                        }
                                    ))
                                    .labelsHidden()
                                    .toggleStyle(.switch)
                                    .controlSize(.small)

                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(ts.label.isEmpty ? ts.name : ts.label)
                                                .font(.system(size: 12.5, weight: .semibold))
                                            Text(ts.name)
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(.secondary)
                                            if ts.configured {
                                                Text(l.t("已配置", "Configured"))
                                                    .font(.system(size: 10))
                                                    .foregroundStyle(.green)
                                            }
                                        }
                                        if !ts.description.isEmpty {
                                            Text(ts.description)
                                                .font(.system(size: 11.5))
                                                .foregroundStyle(.secondary)
                                        }
                                        if !ts.tools.isEmpty {
                                            Text("\(ts.tools.count) \(l.t("个工具", "tools")): \(ts.tools.prefix(6).joined(separator: ", "))\(ts.tools.count > 6 ? "…" : "")")
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(.tertiary)
                                        }
                                    }

                                    Spacer()

                                    Button(l.t("配置", "Configure")) {
                                        inspectingToolset = ts
                                    }
                                    .controlSize(.small)
                                }
                                Divider()
                            }
                        }
                        .padding(4)
                    }
                }

                // Terminal Backends
                if let term = terminalView {
                    GroupBox(l.t("终端后端探测", "Terminal Backends")) {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(term.backends) { row in
                                HStack(alignment: .top, spacing: 10) {
                                    Circle()
                                        .fill(row.status == "ready" || row.status == "available" ? Color.green : Color.orange)
                                        .frame(width: 8, height: 8)
                                        .padding(.top, 4)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(row.label)
                                                .font(.system(size: 12.5, weight: .semibold))
                                            Text("(\(row.status))")
                                                .font(.system(size: 11))
                                                .foregroundStyle(.secondary)
                                        }
                                        if !row.description.isEmpty {
                                            Text(row.description)
                                                .font(.system(size: 11.5))
                                                .foregroundStyle(.secondary)
                                        }
                                        if !row.detail.isEmpty {
                                            Text(row.detail)
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(.tertiary)
                                        }
                                    }
                                    Spacer()
                                    if row.name == term.active || row.active {
                                        Text(l.t("当前使用", "Active"))
                                            .font(.system(size: 11, weight: .medium))
                                            .foregroundStyle(.green)
                                    } else {
                                        Button(l.t("切换", "Use")) {
                                            Task { await switchTerminalBackend(row.name) }
                                        }
                                        .controlSize(.small)
                                    }
                                }
                                Divider()
                            }
                        }
                        .padding(4)
                    }
                }

                // Computer Use status
                if let cu = computerUse {
                    GroupBox(l.t("Computer Use 权限与状态", "Computer Use Status")) {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 12) {
                                Text("\(l.t("平台", "Platform")): \(cu.platform.isEmpty ? "-" : cu.platform)")
                                    .font(.system(size: 12))
                                Text("\(l.t("已安装", "Installed")): \(cu.installed ? "✓" : "✗")")
                                    .font(.system(size: 12))
                                if let ready = cu.ready {
                                    Text("\(l.t("就绪", "Ready")): \(ready ? "✓" : "✗")")
                                        .font(.system(size: 12))
                                        .foregroundStyle(ready ? .green : .orange)
                                }
                                if let acc = cu.accessibility {
                                    Text("\(l.t("辅助功能", "Accessibility")): \(acc ? "✓" : "✗")")
                                        .font(.system(size: 12))
                                }
                                if let sr = cu.screenRecording {
                                    Text("\(l.t("录屏权限", "Screen Recording")): \(sr ? "✓" : "✗")")
                                        .font(.system(size: 12))
                                }
                            }
                            if let err = cu.error {
                                Text(err)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.orange)
                            }
                            ForEach(cu.checks) { chk in
                                HStack(spacing: 6) {
                                    Text("[\(chk.status)] \(chk.label):")
                                        .font(.system(size: 11.5, weight: .medium))
                                    Text(chk.message)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .padding(4)
                    }
                }
            }
            .padding(16)
        }
        .task {
            await loadAll(force: false)
        }
        .sheet(item: $inspectingToolset) { ts in
            ToolsetDetailConfigSheet(store: store, bot: bot, account: account, client: client, toolset: ts)
        }
    }

    private func loadAll(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: [GatewayToolsetItem], needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .toolsets,
            loginVersion: loginVersion
        ) {
            toolsets = cached.value
            if !cached.needsRevalidate && terminalView != nil { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .toolsets, loginVersion: loginVersion)
        do {
            let fetched = try await client.listToolsets(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(fetched, fence: fence) {
                toolsets = fetched
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        terminalView = try? await client.listTerminalBackends(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
        computerUse = try? await client.getComputerUseStatus(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
        loading = false
    }

    private func toggleToolset(_ ts: GatewayToolsetItem, enabled: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        let previous = toolsets
        var optimistic = toolsets
        if let idx = optimistic.firstIndex(where: { $0.name == ts.name }) {
            optimistic[idx].enabled = enabled
        }
        toolsets = optimistic
        let fence = store.gatewaySettingsCache.beginWrite(accountId: account.id, section: .toolsets, loginVersion: loginVersion, optimisticValue: optimistic)
        errorMessage = nil
        do {
            try await client.toggleToolset(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: ts.name, enabled: enabled, proxy: account.proxy)
            _ = store.gatewaySettingsCache.completeWrite(optimistic, fence: fence)
        } catch {
            if store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence) {
                toolsets = previous
            }
            errorMessage = error.localizedDescription
        }
    }

    private func switchTerminalBackend(_ backend: String) async {
        errorMessage = nil
        do {
            let saved = try await client.setTerminalBackend(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, backend: backend, proxy: account.proxy)
            statusMessage = store.l10n.t("已切换终端后端为 \(saved)", "Terminal backend switched to \(saved)")
            terminalView = try? await client.listTerminalBackends(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct ToolsetDetailConfigSheet: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardSkillsToolsMCPGatewayProtocol
    let toolset: GatewayToolsetItem
    @Environment(\.dismiss) private var dismiss

    @State private var configView: ToolsetConfigView?
    @State private var modelsView: ToolsetModelsView?
    @State private var envInputs: [String: String] = [:]
    @State private var loading = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?
    @State private var postSetupStatus: GatewayActionStatus?

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("\(l.t("工具集配置", "Toolset Configuration")): \(toolset.label.isEmpty ? toolset.name : toolset.label)")
                    .font(.system(size: 14, weight: .semibold))
                Spacer()
                Button(l.t("关闭", "Close")) { dismiss() }
            }
            if let errorMessage {
                Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.red)
            }
            if let statusMessage {
                Label(statusMessage, systemImage: "checkmark.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.green)
            }

            if loading {
                HStack { Spacer(); ProgressView(); Spacer() }.padding(24)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if let mv = modelsView, mv.hasModels, !mv.models.isEmpty {
                            GroupBox(l.t("专用模型", "Toolset Model")) {
                                VStack(alignment: .leading, spacing: 6) {
                                    ForEach(mv.models) { model in
                                        HStack {
                                            VStack(alignment: .leading, spacing: 1) {
                                                Text(model.display)
                                                    .font(.system(size: 12, weight: model.id == mv.current ? .semibold : .regular))
                                                let meta = [model.speed, model.price, model.strengths].compactMap { $0 }.joined(separator: " · ")
                                                if !meta.isEmpty {
                                                    Text(meta)
                                                        .font(.system(size: 10.5))
                                                        .foregroundStyle(.secondary)
                                                }
                                            }
                                            Spacer()
                                            if model.id == mv.current {
                                                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                                            } else {
                                                Button(l.t("选用", "Select")) {
                                                    Task { await selectModel(model.id, provider: mv.provider) }
                                                }
                                                .controlSize(.small)
                                                .disabled(saving)
                                            }
                                        }
                                        Divider()
                                    }
                                }
                                .padding(4)
                            }
                        }

                        if let cfg = configView, !cfg.providers.isEmpty {
                            GroupBox(l.t("供应商与环境变量", "Providers & Environment Variables")) {
                                VStack(alignment: .leading, spacing: 10) {
                                    ForEach(cfg.providers) { prov in
                                        VStack(alignment: .leading, spacing: 6) {
                                            HStack {
                                                Text(prov.name)
                                                    .font(.system(size: 12.5, weight: .semibold))
                                                if let badge = prov.badge {
                                                    Text(badge)
                                                        .font(.system(size: 10))
                                                        .padding(.horizontal, 6)
                                                        .padding(.vertical, 1)
                                                        .background(Color.accentColor.opacity(0.14))
                                                        .clipShape(Capsule())
                                                }
                                                Spacer()
                                                if let caps = prov.capabilities, !caps.isEmpty {
                                                    ForEach(caps, id: \.self) { cap in
                                                        Button(l.t("设为 \(cap)", "Use for \(cap)")) {
                                                            Task { await selectProvider(prov.name, capability: cap) }
                                                        }
                                                        .controlSize(.small)
                                                        .disabled(saving)
                                                    }
                                                } else if prov.isActive {
                                                    Text(l.t("当前激活", "Active"))
                                                        .font(.system(size: 11, weight: .medium))
                                                        .foregroundStyle(.green)
                                                } else {
                                                    Button(l.t("启用供应商", "Activate")) {
                                                        Task { await selectProvider(prov.name, capability: nil) }
                                                    }
                                                    .controlSize(.small)
                                                    .disabled(saving)
                                                }
                                                if let postSetup = prov.postSetup {
                                                    Button(l.t("后置安装", "Post-Setup")) {
                                                        Task { await runPostSetup(key: postSetup) }
                                                    }
                                                    .controlSize(.small)
                                                    .disabled(saving)
                                                }
                                            }

                                            if !prov.envVars.isEmpty {
                                                ForEach(prov.envVars) { envVar in
                                                    HStack(spacing: 8) {
                                                        VStack(alignment: .leading, spacing: 1) {
                                                            Text(envVar.key)
                                                                .font(.system(size: 11, design: .monospaced))
                                                            Text(envVar.isSet ? l.t("已配置（留空不变）", "Configured") : envVar.prompt)
                                                                .font(.system(size: 10))
                                                                .foregroundStyle(envVar.isSet ? Color.green : Color.secondary)
                                                        }
                                                        .frame(width: 200, alignment: .leading)
                                                        SecureField(l.t("输入新值…", "Enter secret value…"), text: Binding(
                                                            get: { envInputs[envVar.key] ?? "" },
                                                            set: { envInputs[envVar.key] = $0 }
                                                        ))
                                                        .textFieldStyle(.roundedBorder)
                                                        .controlSize(.small)
                                                    }
                                                }
                                                HStack {
                                                    Spacer()
                                                    Button(l.t("保存此供应商环境变量", "Save Env Vars")) {
                                                        Task { await saveEnvVars(for: prov) }
                                                    }
                                                    .controlSize(.small)
                                                    .disabled(saving)
                                                }
                                            }
                                        }
                                        Divider()
                                    }
                                }
                                .padding(4)
                            }
                        }

                        if let ps = postSetupStatus {
                            GroupBox(l.t("后置安装输出", "Post-Setup Output")) {
                                Text(ps.lines.suffix(30).joined(separator: "\n"))
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .textSelection(.enabled)
                            }
                        }
                    }
                }
            }
        }
        .padding(16)
        .frame(width: 660, height: 520)
        .task { await loadDetail() }
    }

    private func loadDetail() async {
        loading = true
        errorMessage = nil
        do {
            configView = try await client.getToolsetConfig(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: toolset.name, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
        modelsView = try? await client.getToolsetModels(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: toolset.name, provider: nil, proxy: account.proxy)
        loading = false
    }

    private func selectModel(_ modelId: String, provider: String?) async {
        saving = true
        errorMessage = nil
        do {
            _ = try await client.setToolsetModel(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: toolset.name, model: modelId, provider: provider, proxy: account.proxy)
            statusMessage = store.l10n.t("工具集模型已更新", "Toolset model updated")
            modelsView = try? await client.getToolsetModels(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: toolset.name, provider: provider, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func selectProvider(_ provider: String, capability: String?) async {
        saving = true
        errorMessage = nil
        do {
            let res = try await client.setToolsetProvider(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: toolset.name, provider: provider, capability: capability, proxy: account.proxy)
            statusMessage = res.needsNousAuth == true
                ? store.l10n.t("已保存，但此功能需要 Nous OAuth 授权", "Saved; Nous OAuth required")
                : store.l10n.t("工具集供应商已保存", "Toolset provider saved")
            await loadDetail()
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func saveEnvVars(for prov: ToolsetProviderRow) async {
        var payload: [String: String] = [:]
        for ev in prov.envVars {
            if let val = envInputs[ev.key], !val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                payload[ev.key] = val
            }
        }
        guard !payload.isEmpty else {
            errorMessage = store.l10n.t("请先填写至少一个环境变量值", "Enter at least one environment variable value")
            return
        }
        saving = true
        errorMessage = nil
        do {
            _ = try await client.setToolsetEnv(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: toolset.name, env: payload, proxy: account.proxy)
            for k in payload.keys { envInputs.removeValue(forKey: k) }
            statusMessage = store.l10n.t("环境变量已保存（凭据已脱敏）", "Environment variables saved")
            await loadDetail()
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func runPostSetup(key: String) async {
        saving = true
        errorMessage = nil
        do {
            let res = try await client.runToolsetPostSetup(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: toolset.name, key: key, proxy: account.proxy)
            statusMessage = store.l10n.t("已启动后置安装任务：\(res.name)", "Post-setup started: \(res.name)")
            for _ in 0..<40 {
                let st = try await client.getGatewayActionStatus(accountId: account.id, baseURL: account.baseURL, name: res.name, lines: 50, actionId: res.actionId, proxy: account.proxy)
                postSetupStatus = st
                if !st.running { break }
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}

// MARK: - 6B.3 Reusable Profile Settings Section Editor (Used by 6B Runtime/Browser/Delegation & 6C Memory/Security)

struct ProfileSettingsPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardSkillsToolsMCPGatewayProtocol
    let titleZh: String
    let titleEn: String
    let sectionIds: [String]

    @State private var loadedValues: [String: ProfileSettingValue] = [:]
    @State private var draftValues: [String: ProfileSettingValue] = [:]
    @State private var loading = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    private var visibleSections: [ProfileSettingSectionSpec] {
        ProfileSettingsSchema.sections.filter { sectionIds.contains($0.id) }
    }

    private var dirtyChanges: [String: ProfileSettingValue] {
        var diff: [String: ProfileSettingValue] = [:]
        for (k, v) in draftValues where loadedValues[k] != nil && loadedValues[k] != v {
            diff[k] = v
        }
        return diff
    }

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(l.t(titleZh, titleEn))
                        .font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button {
                        Task { await load() }
                    } label: {
                        Label(l.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                    }
                    .controlSize(.small)
                    .disabled(loading || saving)

                    Button(l.t("保存修改", "Save Changes")) {
                        Task { await save() }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(saving || dirtyChanges.isEmpty)
                }

                if let errorMessage {
                    Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.red)
                }
                if let statusMessage {
                    Label(statusMessage, systemImage: "checkmark.circle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.green)
                }

                if loading && loadedValues.isEmpty {
                    HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 30)
                } else {
                    let renderedSections = visibleSections.filter { sec in
                        sec.fields.contains { loadedValues[$0.key] != nil }
                    }
                    if renderedSections.isEmpty {
                        Text(l.t("当前网关未公开此分组下的配置项。", "The gateway did not expose fields in this section."))
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(renderedSections) { section in
                            GroupBox(l.t(section.titleZh, section.titleEn)) {
                                VStack(alignment: .leading, spacing: 10) {
                                    ForEach(section.fields.filter { loadedValues[$0.key] != nil }) { field in
                                        fieldRow(field, l: l)
                                    }
                                }
                                .padding(6)
                            }
                        }
                    }
                }
            }
            .padding(16)
        }
        .task { await load() }
    }

    @ViewBuilder
    private func fieldRow(_ field: ProfileSettingFieldSpec, l: L10n) -> some View {
        let label = l.t(field.labelZh, field.labelEn)
        switch field.kind {
        case .boolean:
            Toggle(label, isOn: Binding(
                get: {
                    if case .bool(let b) = draftValues[field.key] { return b }
                    return false
                },
                set: { draftValues[field.key] = .bool($0) }
            ))
            .font(.system(size: 12.5))

        case .text:
            HStack {
                Text(label)
                    .font(.system(size: 12.5))
                    .frame(width: 240, alignment: .leading)
                TextField("", text: Binding(
                    get: {
                        if case .text(let s) = draftValues[field.key] { return s }
                        return ""
                    },
                    set: { draftValues[field.key] = .text($0) }
                ))
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
            }

        case .stringList(let placeholder):
            VStack(alignment: .leading, spacing: 4) {
                Text(label)
                    .font(.system(size: 12.5))
                TextEditor(text: Binding(
                    get: {
                        if case .text(let s) = draftValues[field.key] { return s }
                        return ""
                    },
                    set: { draftValues[field.key] = .text($0) }
                ))
                .font(.system(size: 11.5, design: .monospaced))
                .frame(height: 68)
                .overlay(RoundedRectangle(cornerRadius: 5).stroke(Color.primary.opacity(0.12)))
                if !placeholder.isEmpty {
                    Text(placeholder)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(.tertiary)
                }
            }

        case .choice(let choices):
            HStack {
                Text(label)
                    .font(.system(size: 12.5))
                    .frame(width: 240, alignment: .leading)
                Picker("", selection: Binding(
                    get: {
                        if case .text(let s) = draftValues[field.key] { return s }
                        return choices.first?.value ?? ""
                    },
                    set: { draftValues[field.key] = .text($0) }
                )) {
                    ForEach(choices) { opt in
                        Text(l.t(opt.labelZh, opt.labelEn)).tag(opt.value)
                    }
                }
                .labelsHidden()
                .controlSize(.small)
            }

        case .number(_, _, let whole, let nullable):
            HStack {
                Text(label)
                    .font(.system(size: 12.5))
                    .frame(width: 240, alignment: .leading)
                TextField(nullable ? l.t("留空为不限", "Empty = unlimited") : "", text: Binding(
                    get: {
                        if case .number(let n) = draftValues[field.key], let val = n {
                            return whole ? String(Int(val)) : String(val)
                        }
                        return ""
                    },
                    set: { raw in
                        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                        if trimmed.isEmpty && nullable {
                            draftValues[field.key] = .number(nil)
                        } else if let d = Double(trimmed) {
                            draftValues[field.key] = .number(d)
                        }
                    }
                ))
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .frame(width: 140)
            }
        }
    }

    private func load() async {
        loading = true
        errorMessage = nil
        do {
            let vals = try await client.readProfileSettings(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            loadedValues = vals
            draftValues = vals
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func save() async {
        let changes = dirtyChanges
        guard !changes.isEmpty else { return }
        saving = true
        errorMessage = nil
        statusMessage = nil
        do {
            let confirmed = try await client.saveProfileSettings(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                before: loadedValues,
                changes: changes,
                proxy: account.proxy
            )
            loadedValues = confirmed
            draftValues = confirmed
            statusMessage = store.l10n.t("设置已保存并校验", "Settings saved and verified")
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}

// MARK: - 6B.4 MCP Servers & Native Loopback OAuth Pane (No deprecated /api/mcp/catalog/install)

struct MCPServersPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardSkillsToolsMCPGatewayProtocol

    @State private var servers: [GatewayMCPServer] = []
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    @State private var showAddSheet = false
    @State private var addDraft = MCPServerDraft()
    @State private var addTransportIsHTTP = true
    @State private var addArgsText = ""
    @State private var addEnvText = ""
    @State private var saving = false

    @State private var testingServer: String?
    @State private var testResults: [String: MCPTestResult] = [:]
    @State private var editingToolsServer: GatewayMCPServer?
    @State private var includeText = ""
    @State private var excludeText = ""

    // Native loopback OAuth state
    @State private var oauthServerName: String?
    @State private var oauthSessionId: String?
    @State private var oauthStatus: MCPOAuthStatus?
    @State private var oauthPollTask: Task<Void, Never>?

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(l.t("MCP 服务与 OAuth 授权", "MCP Servers & OAuth"))
                        .font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button {
                        addDraft = MCPServerDraft()
                        addTransportIsHTTP = true
                        addArgsText = ""
                        addEnvText = ""
                        showAddSheet = true
                    } label: {
                        Label(l.t("添加 MCP 服务", "Add Server"), systemImage: "plus")
                    }
                    .controlSize(.small)
                    Button {
                        Task { await load(force: true) }
                    } label: {
                        Label(l.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                    }
                    .controlSize(.small)
                    .disabled(loading)
                }

                if let errorMessage {
                    Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.red)
                }
                if let statusMessage {
                    Label(statusMessage, systemImage: "checkmark.circle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(.green)
                }

                if let activeName = oauthServerName, let activeSession = oauthSessionId, oauthStatus == .pending {
                    GroupBox {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text(l.t("正在等待 \(activeName) 的浏览器 OAuth 回调（127.0.0.1 本地监听）…", "Waiting for \(activeName) browser OAuth callback on 127.0.0.1…"))
                                .font(.system(size: 12))
                            Spacer()
                            Button(l.t("取消授权", "Cancel")) {
                                Task { await cancelOAuth(name: activeName, sessionId: activeSession) }
                            }
                            .controlSize(.small)
                        }
                        .padding(4)
                    }
                }

                if loading && servers.isEmpty {
                    HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 30)
                } else if servers.isEmpty {
                    Text(l.t("尚未配置 MCP 服务。点击右上角“添加 MCP 服务”连接 HTTP 或 Stdio MCP 节点。", "No MCP servers configured. Click \"Add Server\" to add an HTTP or Stdio MCP endpoint."))
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(servers) { srv in
                        GroupBox {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(alignment: .top, spacing: 10) {
                                    Toggle("", isOn: Binding(
                                        get: { srv.enabled },
                                        set: { nextVal in
                                            Task { await toggleServer(srv, enabled: nextVal) }
                                        }
                                    ))
                                    .labelsHidden()
                                    .toggleStyle(.switch)
                                    .controlSize(.small)

                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack(spacing: 6) {
                                            Text(srv.name)
                                                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                            if let auth = srv.auth {
                                                Text(auth)
                                                    .font(.system(size: 10))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1)
                                                    .background(Color.accentColor.opacity(0.14))
                                                    .clipShape(Capsule())
                                            }
                                            if let plugin = srv.plugin {
                                                Text(plugin)
                                                    .font(.system(size: 10))
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                        if let url = srv.url {
                                            Text("HTTP · \(url)")
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundStyle(.secondary)
                                        } else if let cmd = srv.command {
                                            Text("Stdio · \(cmd) \(srv.args.joined(separator: " "))")
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundStyle(.secondary)
                                        }
                                        if !srv.envKeys.isEmpty {
                                            Text("Env: \(srv.envKeys.joined(separator: ", "))")
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(.tertiary)
                                        }
                                        if let filter = srv.tools {
                                            let inc = filter.include?.joined(separator: ", ") ?? ""
                                            let exc = filter.exclude?.joined(separator: ", ") ?? ""
                                            Text("\(l.t("工具过滤", "Tool Filter")): \(inc.isEmpty ? "" : "include[\(inc)] ") \(exc.isEmpty ? "" : "exclude[\(exc)]")")
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(.secondary)
                                        }
                                    }

                                    Spacer()

                                    HStack(spacing: 6) {
                                        if srv.url != nil {
                                            Button(l.t("OAuth 授权", "OAuth")) {
                                                Task { await startOAuth(name: srv.name) }
                                            }
                                            .controlSize(.small)
                                        }
                                        Button(l.t("测试", "Test")) {
                                            Task { await testServer(srv.name) }
                                        }
                                        .controlSize(.small)
                                        .disabled(testingServer == srv.name)

                                        Button(l.t("工具过滤", "Tools")) {
                                            includeText = srv.tools?.include?.joined(separator: "\n") ?? ""
                                            excludeText = srv.tools?.exclude?.joined(separator: "\n") ?? ""
                                            editingToolsServer = srv
                                        }
                                        .controlSize(.small)

                                        Button(role: .destructive) {
                                            Task { await removeServer(srv.name) }
                                        } label: {
                                            Image(systemName: "trash")
                                        }
                                        .controlSize(.small)
                                    }
                                }

                                if let tr = testResults[srv.name] {
                                    let latencyPart = tr.latencyMs.map { " · \(Int($0))ms" } ?? ""
                                    let summary = tr.ok
                                        ? l.t("连接正常 · \(tr.tools.count) 个工具\(latencyPart)", "Connected · \(tr.tools.count) tools\(latencyPart)")
                                        : (tr.message ?? l.t("连接失败", "Failed"))
                                    HStack(spacing: 8) {
                                        Image(systemName: tr.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                                            .foregroundStyle(tr.ok ? .green : .red)
                                        Text(summary)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(tr.ok ? Color.secondary : Color.red)
                                    }
                                }
                            }
                            .padding(4)
                        }
                    }
                }
            }
            .padding(16)
        }
        .task { await load(force: false) }
        .onDisappear {
            oauthPollTask?.cancel()
            oauthPollTask = nil
        }
        .sheet(isPresented: $showAddSheet) { addServerSheet(l: l) }
        .sheet(item: $editingToolsServer) { srv in toolsFilterSheet(server: srv, l: l) }
    }

    @ViewBuilder
    private func addServerSheet(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(l.t("添加 MCP 服务", "Add MCP Server"))
                .font(.system(size: 15, weight: .semibold))
            TextField(l.t("服务名称（如 github-mcp）", "Server name (e.g. github-mcp)"), text: $addDraft.name)
                .textFieldStyle(.roundedBorder)

            Picker(l.t("传输方式", "Transport"), selection: $addTransportIsHTTP) {
                Text("HTTP / Streamable HTTP").tag(true)
                Text("Stdio").tag(false)
            }
            .pickerStyle(.segmented)

            if addTransportIsHTTP {
                TextField("https://mcp.example.com/mcp", text: $addDraft.url)
                    .textFieldStyle(.roundedBorder)
                SecureField(l.t("Bearer Token（可选，仅用于本次提交）", "Bearer Token (optional)"), text: $addDraft.bearerToken)
                    .textFieldStyle(.roundedBorder)
            } else {
                TextField(l.t("命令（如 npx / uvx / python3）", "Command (e.g. npx / uvx)"), text: $addDraft.command)
                    .textFieldStyle(.roundedBorder)
                TextField(l.t("参数（空格分隔）", "Arguments (space-separated)"), text: $addArgsText)
                    .textFieldStyle(.roundedBorder)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(l.t("环境变量（可选，每行 KEY=VALUE）", "Environment Variables (optional, KEY=VALUE per line)"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                TextEditor(text: $addEnvText)
                    .font(.system(size: 11.5, design: .monospaced))
                    .frame(height: 80)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
            }

            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { showAddSheet = false }
                Button(l.t("添加", "Add")) {
                    Task { await submitAddServer() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(saving || addDraft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(16)
        .frame(width: 520)
    }

    @ViewBuilder
    private func toolsFilterSheet(server: GatewayMCPServer, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("\(l.t("工具过滤", "Tools Filter")): \(server.name)")
                .font(.system(size: 14, weight: .semibold))
            VStack(alignment: .leading, spacing: 4) {
                Text(l.t("仅包含工具（每行一个工具名，留空表示不限制）", "Include tools (one per line, empty = all)"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                TextEditor(text: $includeText)
                    .font(.system(size: 11.5, design: .monospaced))
                    .frame(height: 90)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(l.t("排除工具（每行一个工具名）", "Exclude tools (one per line)"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                TextEditor(text: $excludeText)
                    .font(.system(size: 11.5, design: .monospaced))
                    .frame(height: 90)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
            }
            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { editingToolsServer = nil }
                Button(l.t("保存过滤规则", "Save Filter")) {
                    Task { await saveToolsFilter(for: server) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(saving)
            }
        }
        .padding(16)
        .frame(width: 480)
    }

    // MARK: - MCP Actions

    private func load(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: [GatewayMCPServer], needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .mcpServers,
            loginVersion: loginVersion
        ) {
            servers = cached.value
            if !cached.needsRevalidate { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .mcpServers, loginVersion: loginVersion)
        do {
            let fetched = try await client.listMCPServers(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(fetched, fence: fence) {
                servers = fetched
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func toggleServer(_ srv: GatewayMCPServer, enabled: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        let previous = servers
        var optimistic = servers
        if let idx = optimistic.firstIndex(where: { $0.name == srv.name }) {
            optimistic[idx].enabled = enabled
        }
        servers = optimistic
        let fence = store.gatewaySettingsCache.beginWrite(accountId: account.id, section: .mcpServers, loginVersion: loginVersion, optimisticValue: optimistic)
        errorMessage = nil
        do {
            try await client.toggleMCPServer(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: srv.name, enabled: enabled, proxy: account.proxy)
            _ = store.gatewaySettingsCache.completeWrite(optimistic, fence: fence)
        } catch {
            if store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence) {
                servers = previous
            }
            errorMessage = error.localizedDescription
        }
    }

    private func submitAddServer() async {
        saving = true
        errorMessage = nil
        var draft = addDraft
        if addTransportIsHTTP {
            draft.command = ""
            draft.args = []
        } else {
            draft.url = ""
            draft.bearerToken = ""
            draft.args = addArgsText.split(whereSeparator: \.isWhitespace).map(String.init)
        }
        var envMap: [String: String] = [:]
        for line in addEnvText.components(separatedBy: .newlines) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, let eq = trimmed.firstIndex(of: "=") else { continue }
            let k = String(trimmed[..<eq]).trimmingCharacters(in: .whitespaces)
            let v = String(trimmed[trimmed.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
            if !k.isEmpty { envMap[k] = v }
        }
        draft.env = envMap

        do {
            try await client.addMCPServer(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, draft: draft, proxy: account.proxy)
            showAddSheet = false
            statusMessage = store.l10n.t("MCP 服务已添加", "MCP server added")
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func removeServer(_ name: String) async {
        errorMessage = nil
        do {
            try await client.removeMCPServer(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: name, proxy: account.proxy)
            statusMessage = store.l10n.t("已移除 MCP 服务 \(name)", "Removed MCP server \(name)")
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func testServer(_ name: String) async {
        testingServer = name
        errorMessage = nil
        do {
            testResults[name] = try await client.testMCPServer(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: name, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
        testingServer = nil
    }

    private func saveToolsFilter(for server: GatewayMCPServer) async {
        saving = true
        errorMessage = nil
        let inc = includeText.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let exc = excludeText.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        do {
            _ = try await client.updateMCPServerTools(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                name: server.name,
                include: inc.isEmpty ? nil : inc,
                exclude: exc.isEmpty ? nil : exc,
                proxy: account.proxy
            )
            editingToolsServer = nil
            statusMessage = store.l10n.t("工具过滤规则已保存", "Tool filter saved")
            await load(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func startOAuth(name: String) async {
        errorMessage = nil
        statusMessage = nil
        oauthPollTask?.cancel()
        let expectedVersion = store.currentLoginVersion(for: account.id)
        let weakStore = store
        do {
            let start = try await client.startMCPOAuth(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                name: name,
                coordinator: store.mcpOAuthCoordinator,
                expectedLoginVersion: expectedVersion,
                loginVersionProvider: { accId in
                    await MainActor.run { weakStore.currentLoginVersion(for: accId) }
                },
                proxy: account.proxy
            )
            oauthServerName = name
            oauthSessionId = start.sessionId
            oauthStatus = start.status
            if start.status == .approved {
                statusMessage = store.l10n.t("MCP OAuth 授权已完成", "MCP OAuth approved")
                await load(force: true)
                return
            }
            if let url = HermesValidation.safeExternalHTTPURL(start.authUrl) {
                NSWorkspace.shared.open(url)
            }
            oauthPollTask = Task {
                for _ in 0..<150 {
                    guard !Task.isCancelled else { return }
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    guard !Task.isCancelled else { return }
                    do {
                        let poll = try await client.pollMCPOAuth(
                            accountId: account.id,
                            baseURL: account.baseURL,
                            profile: bot.profileName,
                            name: name,
                            sessionId: start.sessionId,
                            coordinator: store.mcpOAuthCoordinator,
                            proxy: account.proxy
                        )
                        oauthStatus = poll.status
                        if poll.status == .approved {
                            statusMessage = store.l10n.t("\(name) OAuth 授权成功", "\(name) OAuth approved")
                            await load(force: true)
                            return
                        }
                        if poll.status == .error {
                            errorMessage = poll.errorMessage ?? store.l10n.t("MCP OAuth 授权失败", "MCP OAuth failed")
                            return
                        }
                    } catch {
                        errorMessage = error.localizedDescription
                        return
                    }
                }
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func cancelOAuth(name: String, sessionId: String) async {
        oauthPollTask?.cancel()
        oauthPollTask = nil
        try? await client.cancelMCPOAuth(
            accountId: account.id,
            baseURL: account.baseURL,
            profile: bot.profileName,
            name: name,
            sessionId: sessionId,
            coordinator: store.mcpOAuthCoordinator,
            proxy: account.proxy
        )
        oauthStatus = nil
        oauthServerName = nil
        oauthSessionId = nil
    }
}
