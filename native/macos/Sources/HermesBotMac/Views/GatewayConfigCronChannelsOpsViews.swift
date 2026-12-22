import AppKit
import CoreImage.CIFilterBuiltins
import HermesCore
import SwiftUI

// MARK: - 6D.1 Cron Jobs & Automation Blueprints Pane

struct CronAndBlueprintsPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardCronChannelsOpsGatewayProtocol

    enum SubTab: String, CaseIterable, Identifiable {
        case jobs
        case blueprints
        var id: String { rawValue }
    }

    @State private var subTab: SubTab = .jobs
    @State private var jobs: [CronJobItem] = []
    @State private var targets: [CronDeliveryTarget] = []
    @State private var blueprints: [CronBlueprint] = []
    @State private var loading = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    // Create / edit job sheet
    @State private var showJobEditor = false
    @State private var editingJobId: String?
    @State private var jobDraft = CronJobDraft()
    @State private var skillsText = ""
    @State private var toolsetsText = ""
    @State private var restrictToolsets = false

    // Runs history sheet
    @State private var inspectingRunsJob: CronJobItem?
    @State private var runs: [CronJobRun] = []

    // Blueprint instantiation sheet
    @State private var instantiatingBlueprint: CronBlueprint?
    @State private var blueprintValues: [String: String] = [:]

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("定时任务与自动化蓝图", "Cron Jobs & Blueprints"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Picker("", selection: $subTab) {
                    Text(l.t("定时任务 (\(jobs.count))", "Cron Jobs (\(jobs.count))")).tag(SubTab.jobs)
                    Text(l.t("自动化蓝图", "Blueprints")).tag(SubTab.blueprints)
                }
                .pickerStyle(.segmented)
                .frame(width: 240)
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)

            if let errorMessage {
                Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(Color.red)
                    .padding(.horizontal, 16)
            }
            if let statusMessage {
                Label(statusMessage, systemImage: "checkmark.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(Color.green)
                    .padding(.horizontal, 16)
            }

            if subTab == .jobs {
                jobsBody(l: l)
            } else {
                blueprintsBody(l: l)
            }
        }
        .task { await loadJobs(force: false) }
        .onChange(of: subTab) { _, next in
            if next == .blueprints && blueprints.isEmpty {
                Task { await loadBlueprints() }
            }
        }
        .sheet(isPresented: $showJobEditor) { jobEditorSheet(l: l) }
        .sheet(item: $inspectingRunsJob) { job in runsSheet(job: job, l: l) }
        .sheet(item: $instantiatingBlueprint) { bp in blueprintSheet(bp: bp, l: l) }
    }

    @ViewBuilder
    private func jobsBody(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Spacer()
                Button {
                    openNewJobEditor()
                } label: {
                    Label(l.t("新建定时任务", "New Job"), systemImage: "plus")
                }
                .controlSize(.small)
                Button {
                    Task { await loadJobs(force: true) }
                } label: {
                    Label(l.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(loading)
            }
            .padding(.horizontal, 16)

            if loading && jobs.isEmpty {
                HStack { Spacer(); ProgressView(); Spacer() }.padding(24)
            } else if jobs.isEmpty {
                Text(l.t("尚未配置定时任务。", "No cron jobs configured."))
                    .font(.system(size: 12))
                    .foregroundStyle(Color.secondary)
                    .padding(16)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        ForEach(jobs) { job in
                            cronJobCard(job, l: l)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 16)
                }
            }
        }
    }

    @ViewBuilder
    private func cronJobCard(_ job: CronJobItem, l: L10n) -> some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(job.name)
                                .font(.system(size: 13, weight: .semibold))
                            Text(job.schedule)
                                .font(.system(size: 11, design: .monospaced))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(Color.accentColor.opacity(0.12))
                                .clipShape(Capsule())
                            if job.running {
                                Label(l.t("运行中", "Running"), systemImage: "play.circle.fill")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(Color.green)
                            } else if job.paused {
                                Text(l.t("已暂停", "Paused"))
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(Color.orange)
                            }
                            if job.noAgent == true {
                                Text("Script-Only")
                                    .font(.system(size: 10))
                                    .padding(.horizontal, 5)
                                    .background(Color.secondary.opacity(0.15))
                                    .clipShape(Capsule())
                            }
                        }
                        if let prompt = job.prompt, !prompt.isEmpty {
                            Text(prompt)
                                .font(.system(size: 11.5))
                                .foregroundStyle(Color.secondary)
                                .lineLimit(2)
                        } else if let script = job.script, !script.isEmpty {
                            Text("script: \(script)")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(Color.secondary)
                        }
                        let metaParts: [String] = [
                            job.deliver.map { "deliver=\($0)" },
                            job.model.map { "model=\($0)" },
                            job.timezone.map { "tz=\($0)" },
                            job.lastStatus.map { "last=\($0)" }
                        ].compactMap { $0 }
                        if !metaParts.isEmpty {
                            Text(metaParts.joined(separator: " · "))
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(Color.secondary)
                        }
                    }

                    Spacer()

                    HStack(spacing: 5) {
                        if job.running {
                            Button(l.t("停止", "Cancel")) {
                                Task { await cancelJob(job.id) }
                            }
                            .controlSize(.small)
                        } else {
                            Button(l.t("立即运行", "Run")) {
                                Task { await runJob(job.id) }
                            }
                            .controlSize(.small)
                        }
                        Button(job.paused ? l.t("恢复", "Resume") : l.t("暂停", "Pause")) {
                            Task { await togglePause(job) }
                        }
                        .controlSize(.small)
                        Button(l.t("记录", "Runs")) {
                            Task { await openRuns(job) }
                        }
                        .controlSize(.small)
                        Button(l.t("编辑", "Edit")) {
                            openEditJob(job)
                        }
                        .controlSize(.small)
                        Button(role: .destructive) {
                            Task { await deleteJob(job.id) }
                        } label: {
                            Image(systemName: "trash")
                        }
                        .controlSize(.small)
                    }
                }
            }
            .padding(4)
        }
    }

    @ViewBuilder
    private func blueprintsBody(l: L10n) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if blueprints.isEmpty {
                    Text(l.t("暂无可用自动化蓝图。", "No automation blueprints returned by gateway."))
                        .font(.system(size: 12))
                        .foregroundStyle(Color.secondary)
                } else {
                    ForEach(blueprints) { bp in
                        GroupBox {
                            HStack(alignment: .top, spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(bp.title)
                                            .font(.system(size: 13, weight: .semibold))
                                        if !bp.category.isEmpty {
                                            Text(bp.category)
                                                .font(.system(size: 10))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1)
                                                .background(Color.accentColor.opacity(0.12))
                                                .clipShape(Capsule())
                                        }
                                    }
                                    if !bp.description.isEmpty {
                                        Text(bp.description)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(Color.secondary)
                                    }
                                }
                                Spacer()
                                Button(l.t("使用蓝图创建", "Instantiate")) {
                                    var defaults: [String: String] = [:]
                                    for f in bp.fields {
                                        defaults[f.name] = f.defaultValue ?? f.options.first ?? ""
                                    }
                                    blueprintValues = defaults
                                    instantiatingBlueprint = bp
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }
                            .padding(4)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func jobEditorSheet(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(editingJobId == nil ? l.t("新建定时任务", "New Cron Job") : l.t("编辑定时任务", "Edit Cron Job"))
                .font(.system(size: 15, weight: .semibold))
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        TextField(l.t("任务名称", "Job name"), text: $jobDraft.name)
                            .textFieldStyle(.roundedBorder)
                        TextField(l.t("定时周期（如 0 9 * * * 或 every 30m）", "Schedule (cron or every 30m)"), text: $jobDraft.schedule)
                            .textFieldStyle(.roundedBorder)
                    }
                    HStack(spacing: 8) {
                        TextField(l.t("投递目标（如 local / telegram）", "Deliver target"), text: $jobDraft.deliver)
                            .textFieldStyle(.roundedBorder)
                        TextField(l.t("时区（可选，如 Asia/Shanghai）", "Timezone (optional)"), text: $jobDraft.timezone)
                            .textFieldStyle(.roundedBorder)
                    }
                    Toggle(l.t("仅执行脚本模式（no_agent）", "Script-only mode (no_agent)"), isOn: $jobDraft.noAgent)
                    if jobDraft.noAgent {
                        TextField(l.t("脚本路径或命令（script）", "Script path or command"), text: $jobDraft.script)
                            .textFieldStyle(.roundedBorder)
                    }
                    Text(l.t("任务提示词（Prompt）", "Prompt")).font(.system(size: 12))
                    TextEditor(text: $jobDraft.prompt)
                        .font(.system(size: 12, design: .monospaced))
                        .frame(height: 90)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))

                    GroupBox(l.t("v1.0.0 高级运行参数", "v1.0.0 Advanced Options")) {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) {
                                TextField(l.t("指定供应商（provider，可选）", "Provider (optional)"), text: $jobDraft.provider)
                                    .textFieldStyle(.roundedBorder)
                                TextField(l.t("指定模型（model，可选）", "Model (optional)"), text: $jobDraft.model)
                                    .textFieldStyle(.roundedBorder)
                            }
                            HStack(spacing: 8) {
                                TextField(l.t("工作目录（workdir，可选）", "Workdir (optional)"), text: $jobDraft.workdir)
                                    .textFieldStyle(.roundedBorder)
                                TextField(l.t("重复次数（repeat，可选）", "Repeat (optional)"), text: $jobDraft.repeatValue)
                                    .textFieldStyle(.roundedBorder)
                                    .frame(width: 150)
                            }
                            TextField(l.t("预加载 Skills（逗号分隔）", "Skills (comma-separated)"), text: $skillsText)
                                .textFieldStyle(.roundedBorder)
                            Toggle(l.t("限制启用工具集（enabled_toolsets）", "Restrict enabled toolsets"), isOn: $restrictToolsets)
                            if restrictToolsets {
                                TextField(l.t("允许的工具集（逗号分隔，留空表示零工具）", "Allowed toolsets (comma-separated, empty = none)"), text: $toolsetsText)
                                    .textFieldStyle(.roundedBorder)
                            }
                            Toggle(l.t("创建/保存为暂停状态", "Paused"), isOn: $jobDraft.paused)
                        }
                        .padding(4)
                    }
                }
            }
            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { showJobEditor = false }
                Button(l.t("保存", "Save")) {
                    Task { await saveJob() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(saving || jobDraft.schedule.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(16)
        .frame(width: 640, height: 520)
    }

    @ViewBuilder
    private func runsSheet(job: CronJobItem, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("\(l.t("执行历史", "Run History")): \(job.name)")
                    .font(.system(size: 14, weight: .semibold))
                Spacer()
                Button(l.t("关闭", "Close")) { inspectingRunsJob = nil }
            }
            if runs.isEmpty {
                Text(l.t("暂无历史运行记录。", "No runs recorded yet."))
                    .foregroundStyle(Color.secondary)
                Spacer()
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(runs) { run in
                            GroupBox {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack {
                                        Text(run.status.uppercased())
                                            .font(.system(size: 11, weight: .bold))
                                            .foregroundStyle(run.status == "success" ? Color.green : (run.status == "failed" ? Color.red : Color.orange))
                                        if let s = run.startedAt {
                                            Text(s).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Color.secondary)
                                        }
                                        Spacer()
                                        if let ms = run.durationMs {
                                            Text("\(Int(ms)) ms").font(.system(size: 10.5)).foregroundStyle(Color.secondary)
                                        }
                                    }
                                    if let sum = run.summary, !sum.isEmpty {
                                        Text(sum).font(.system(size: 11.5)).lineLimit(4)
                                    }
                                    if let err = run.error, !err.isEmpty {
                                        Text(err).font(.system(size: 11)).foregroundStyle(Color.red)
                                    }
                                }
                                .padding(4)
                            }
                        }
                    }
                }
            }
        }
        .padding(16)
        .frame(width: 600, height: 420)
    }

    @ViewBuilder
    private func blueprintSheet(bp: CronBlueprint, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("\(l.t("实例化蓝图", "Instantiate Blueprint")): \(bp.title)")
                .font(.system(size: 14, weight: .semibold))
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(bp.fields) { field in
                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(field.label)\(field.optional ? "" : " *")").font(.system(size: 12, weight: .medium))
                            if !field.options.isEmpty {
                                Picker("", selection: Binding(
                                    get: { blueprintValues[field.name] ?? field.options.first ?? "" },
                                    set: { blueprintValues[field.name] = $0 }
                                )) {
                                    ForEach(field.options, id: \.self) { opt in
                                        Text(opt).tag(opt)
                                    }
                                }
                                .labelsHidden()
                            } else {
                                TextField(field.help, text: Binding(
                                    get: { blueprintValues[field.name] ?? "" },
                                    set: { blueprintValues[field.name] = $0 }
                                ))
                                .textFieldStyle(.roundedBorder)
                            }
                            if !field.help.isEmpty {
                                Text(field.help).font(.system(size: 10.5)).foregroundStyle(Color.secondary)
                            }
                        }
                    }
                }
            }
            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { instantiatingBlueprint = nil }
                Button(l.t("创建任务", "Create Job")) {
                    Task { await instantiate(bp) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(saving)
            }
        }
        .padding(16)
        .frame(width: 520, height: 420)
    }

    private func openNewJobEditor() {
        editingJobId = nil
        jobDraft = CronJobDraft()
        skillsText = ""
        toolsetsText = ""
        restrictToolsets = false
        showJobEditor = true
    }

    private func openEditJob(_ job: CronJobItem) {
        editingJobId = job.id
        jobDraft = CronJobDraft(
            name: job.name,
            schedule: job.scheduleInput.isEmpty ? job.schedule : job.scheduleInput,
            prompt: job.prompt ?? "",
            deliver: job.deliver ?? "local",
            paused: job.paused,
            repeatValue: job.repeatValue ?? "",
            model: job.model ?? "",
            provider: job.provider ?? "",
            skills: job.skills ?? [],
            workdir: job.workdir ?? "",
            timezone: job.timezone ?? "",
            script: job.script ?? "",
            noAgent: job.noAgent ?? false,
            enabledToolsets: job.enabledToolsets
        )
        skillsText = (job.skills ?? []).joined(separator: ", ")
        restrictToolsets = job.enabledToolsets != nil
        toolsetsText = (job.enabledToolsets ?? []).joined(separator: ", ")
        showJobEditor = true
    }

    private func loadJobs(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: [CronJobItem], needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .cron,
            loginVersion: loginVersion
        ) {
            jobs = cached.value
            if !cached.needsRevalidate { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .cron, loginVersion: loginVersion)
        do {
            let fetched = try await client.listCronJobs(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(fetched, fence: fence) {
                jobs = fetched
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        targets = (try? await client.listCronTargets(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)) ?? []
        loading = false
    }

    private func loadBlueprints() async {
        errorMessage = nil
        do {
            blueprints = try await client.listCronBlueprints(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveJob() async {
        saving = true
        errorMessage = nil
        var draft = jobDraft
        draft.skills = skillsText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if restrictToolsets {
            draft.enabledToolsets = toolsetsText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        } else {
            draft.enabledToolsets = nil
        }
        do {
            if let editId = editingJobId {
                _ = try await client.updateCronJob(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, jobId: editId, draft: draft, proxy: account.proxy)
                statusMessage = store.l10n.t("定时任务已更新", "Cron job updated")
            } else {
                _ = try await client.createCronJob(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, draft: draft, proxy: account.proxy)
                statusMessage = store.l10n.t("定时任务已创建", "Cron job created")
            }
            showJobEditor = false
            await loadJobs(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func togglePause(_ job: CronJobItem) async {
        errorMessage = nil
        do {
            try await client.toggleCronJob(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, jobId: job.id, pause: !job.paused, proxy: account.proxy)
            await loadJobs(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func runJob(_ id: String) async {
        errorMessage = nil
        do {
            try await client.runCronJob(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, jobId: id, proxy: account.proxy)
            statusMessage = store.l10n.t("已触发定时任务执行", "Cron job triggered")
            await loadJobs(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func cancelJob(_ id: String) async {
        errorMessage = nil
        do {
            let res = try await client.cancelCronJob(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, jobId: id, proxy: account.proxy)
            statusMessage = res.detail ?? store.l10n.t("已请求停止任务", "Cancel requested")
            await loadJobs(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func deleteJob(_ id: String) async {
        errorMessage = nil
        do {
            try await client.deleteCronJob(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, jobId: id, proxy: account.proxy)
            await loadJobs(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func openRuns(_ job: CronJobItem) async {
        errorMessage = nil
        do {
            runs = try await client.listCronRuns(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, jobId: job.id, limit: 25, proxy: account.proxy)
            inspectingRunsJob = job
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func instantiate(_ bp: CronBlueprint) async {
        saving = true
        errorMessage = nil
        do {
            _ = try await client.instantiateCronBlueprint(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, blueprint: bp.key, values: blueprintValues, proxy: account.proxy)
            instantiatingBlueprint = nil
            statusMessage = store.l10n.t("蓝图任务已创建", "Blueprint job created")
            subTab = .jobs
            await loadJobs(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}

// MARK: - 6D.2 Messaging Channels, QR Onboarding & Pairings Pane

struct ChannelsAndPairingsPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardCronChannelsOpsGatewayProtocol

    @State private var channels: [GatewayChannelItem] = []
    @State private var pairings: [PairingItem] = []
    @State private var loading = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?
    @State private var testResults: [String: MessagingChannelTestResult] = [:]

    @State private var editingChannel: GatewayChannelItem?
    @State private var envInputs: [String: String] = [:]

    // QR onboarding sheet
    @State private var qrPlatform: ChannelQRPlatform?
    @State private var qrStatus: ChannelQRStatusResult?
    @State private var qrPollTask: Task<Void, Never>?
    @State private var qrBotName = ""
    @State private var qrAllowedUsers = ""

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(l.t("消息渠道、扫码引导与配对管理", "Messaging Channels, QR Onboarding & Pairings"))
                        .font(.system(size: 15, weight: .semibold))
                    Spacer()
                    Button(l.t("WhatsApp 扫码", "WhatsApp QR")) {
                        openQR(.whatsapp)
                    }
                    .controlSize(.small)
                    Button(l.t("Telegram 引导", "Telegram QR")) {
                        openQR(.telegram)
                    }
                    .controlSize(.small)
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
                        .foregroundStyle(Color.red)
                }
                if let statusMessage {
                    Label(statusMessage, systemImage: "checkmark.circle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(Color.green)
                }

                GroupBox(l.t("已接入消息渠道 (\(channels.count))", "Messaging Platforms (\(channels.count))")) {
                    if loading && channels.isEmpty {
                        HStack { Spacer(); ProgressView(); Spacer() }.padding(16)
                    } else if channels.isEmpty {
                        Text(l.t("网关未返回消息渠道列表。", "No messaging platforms returned."))
                            .font(.system(size: 12))
                            .foregroundStyle(Color.secondary)
                            .padding(8)
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(channels) { ch in
                                channelRow(ch, l: l)
                                Divider()
                            }
                        }
                        .padding(4)
                    }
                }

                GroupBox(l.t("首次配对请求与已授权用户 (\(pairings.count))", "Pairings & Approved Users (\(pairings.count))")) {
                    if pairings.isEmpty {
                        Text(l.t("暂无待审批或已授权的配对记录。", "No pending or approved pairings."))
                            .font(.system(size: 12))
                            .foregroundStyle(Color.secondary)
                            .padding(8)
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(pairings) { item in
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("[\(item.platform)] \(item.username ?? item.userId)")
                                            .font(.system(size: 12.5, weight: .semibold))
                                        Text("ID: \(item.userId)\(item.code.map { " · Code: \($0)" } ?? "") · \(item.status)")
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(Color.secondary)
                                    }
                                    Spacer()
                                    if item.status == "pending" {
                                        Button(l.t("批准", "Approve")) {
                                            Task { await approve(item) }
                                        }
                                        .buttonStyle(.borderedProminent)
                                        .controlSize(.small)
                                    } else {
                                        Button(l.t("撤销", "Revoke"), role: .destructive) {
                                            Task { await revoke(item) }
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
            }
            .padding(16)
        }
        .task { await loadAll(force: false) }
        .onDisappear {
            qrPollTask?.cancel()
            qrPollTask = nil
        }
        .sheet(item: $editingChannel) { ch in channelConfigSheet(ch, l: l) }
        .sheet(item: $qrPlatform) { plat in qrOnboardingSheet(platform: plat, l: l) }
    }

    @ViewBuilder
    private func channelRow(_ ch: GatewayChannelItem, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Toggle("", isOn: Binding(
                    get: { ch.enabled },
                    set: { nextVal in
                        Task { await toggleChannel(ch, enabled: nextVal) }
                    }
                ))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
                .disabled(!ch.canEdit)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(ch.name)
                            .font(.system(size: 13, weight: .semibold))
                        Text(ch.state.isEmpty ? (ch.configured ? "configured" : "unconfigured") : ch.state)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(ch.enabled ? Color.green : Color.secondary)
                    }
                    if !ch.envKeys.isEmpty {
                        let summary = ch.envKeys.map { "\($0.key)\($0.configured ? "✓" : "")" }.joined(separator: ", ")
                        Text(summary)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(Color.secondary)
                    }
                }

                Spacer()

                if ch.canEdit {
                    Button(l.t("测试连接", "Test")) {
                        Task { await testChannel(ch.id) }
                    }
                    .controlSize(.small)
                    Button(l.t("配置凭据", "Credentials")) {
                        envInputs = [:]
                        editingChannel = ch
                    }
                    .controlSize(.small)
                }
            }

            if let tr = testResults[ch.id] {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: tr.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                            .foregroundStyle(tr.ok ? Color.green : Color.red)
                        Text(tr.message ?? (tr.ok ? l.t("渠道连接正常", "Channel connected") : l.t("渠道连接测试失败", "Channel test failed")))
                            .font(.system(size: 11.5))
                            .foregroundStyle(tr.ok ? Color.secondary : Color.red)
                    }
                    if tr.authPosture?.lowercased() == "deny_all" {
                        Label(
                            l.t("安全提示：当前渠道策略为 deny_all，所有外部消息将被拦截，请在下方批准配对用户或配置允许名单。",
                                "Security Notice: auth_posture is deny_all — inbound messages are blocked until you approve pairings or configure allowed users."),
                            systemImage: "exclamationmark.shield.fill"
                        )
                        .font(.system(size: 11))
                        .foregroundStyle(Color.orange)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func channelConfigSheet(_ ch: GatewayChannelItem, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("\(l.t("配置渠道凭据", "Channel Credentials")): \(ch.name)")
                .font(.system(size: 14, weight: .semibold))
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(ch.envKeys) { field in
                        HStack {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(field.key).font(.system(size: 11.5, design: .monospaced))
                                Text(field.configured ? l.t("已配置（留空不变）", "Configured") : (field.label ?? ""))
                                    .font(.system(size: 10))
                                    .foregroundStyle(field.configured ? Color.green : Color.secondary)
                            }
                            .frame(width: 210, alignment: .leading)
                            SecureField(l.t("输入凭据值…", "Enter value…"), text: Binding(
                                get: { envInputs[field.key] ?? "" },
                                set: { envInputs[field.key] = $0 }
                            ))
                            .textFieldStyle(.roundedBorder)
                            .controlSize(.small)
                        }
                    }
                }
            }
            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { editingChannel = nil }
                Button(l.t("保存凭据", "Save")) {
                    Task { await saveChannelEnv(ch) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(saving)
            }
        }
        .padding(16)
        .frame(width: 560, height: 360)
    }

    @ViewBuilder
    private func qrOnboardingSheet(platform: ChannelQRPlatform, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("\(platform.rawValue.capitalized) \(l.t("扫码引导", "QR Onboarding"))")
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Button(l.t("关闭", "Close")) {
                    Task { await closeQR(cancelRemote: qrStatus != nil) }
                }
            }

            if qrStatus == nil {
                if platform == .telegram {
                    TextField(l.t("Bot 名称（可选）", "Bot name (optional)"), text: $qrBotName)
                        .textFieldStyle(.roundedBorder)
                } else {
                    TextField(l.t("允许的手机号/用户（可选）", "Allowed users (optional)"), text: $qrAllowedUsers)
                        .textFieldStyle(.roundedBorder)
                }
                Button(l.t("开始扫码引导", "Start QR Session")) {
                    Task { await startQR(platform) }
                }
                .buttonStyle(.borderedProminent)
            } else if let st = qrStatus {
                Text("\(l.t("状态", "Status")): \(st.status)")
                    .font(.system(size: 12, weight: .semibold))
                if let payload = st.qrPayload, let img = renderQRCodeImage(payload) {
                    HStack {
                        Spacer()
                        Image(nsImage: img)
                            .interpolation(.none)
                            .resizable()
                            .frame(width: 200, height: 200)
                        Spacer()
                    }
                }
                if let deepLink = st.deepLink, let url = HermesValidation.safeExternalHTTPURL(deepLink) {
                    Button(l.t("在浏览器 / 客户端打开引导链接", "Open Onboarding Link")) {
                        NSWorkspace.shared.open(url)
                    }
                    .controlSize(.small)
                }
                if let err = st.error {
                    Text(err).font(.system(size: 11.5)).foregroundStyle(Color.red)
                }
                if platform == .telegram {
                    TextField(l.t("允许的 Telegram 数字用户 ID（逗号分隔）", "Allowed numeric Telegram user IDs"), text: $qrAllowedUsers)
                        .textFieldStyle(.roundedBorder)
                }
                HStack {
                    Button(l.t("取消引导", "Cancel")) {
                        Task { await closeQR(cancelRemote: true) }
                    }
                    Spacer()
                    Button(l.t("应用配置", "Apply")) {
                        Task { await applyQR(platform, pairingId: st.pairingId) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
        }
        .padding(16)
        .frame(width: 460)
    }

    private func renderQRCodeImage(_ payload: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(payload.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        let rep = NSCIImageRep(ciImage: scaled)
        let img = NSImage(size: rep.size)
        img.addRepresentation(rep)
        return img
    }

    private func loadAll(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: [GatewayChannelItem], needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .channels,
            loginVersion: loginVersion
        ) {
            channels = cached.value
            if !cached.needsRevalidate { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .channels, loginVersion: loginVersion)
        do {
            let fetched = try await client.listMessagingChannels(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(fetched, fence: fence) {
                channels = fetched
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        pairings = (try? await client.listPairings(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)) ?? []
        loading = false
    }

    private func toggleChannel(_ ch: GatewayChannelItem, enabled: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        let previous = channels
        var optimistic = channels
        if let idx = optimistic.firstIndex(where: { $0.id == ch.id }) {
            optimistic[idx].enabled = enabled
        }
        channels = optimistic
        let fence = store.gatewaySettingsCache.beginWrite(accountId: account.id, section: .channels, loginVersion: loginVersion, optimisticValue: optimistic)
        errorMessage = nil
        do {
            let res = try await client.saveMessagingChannelConfig(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, channel: ch.id, enabled: enabled, env: [:], clearEnv: [], proxy: account.proxy)
            _ = store.gatewaySettingsCache.completeWrite(optimistic, fence: fence)
            if res.hotServed == true || res.live?.applied == true {
                statusMessage = store.l10n.t("渠道变更已热加载生效", "Channel update hot-reloaded")
            } else {
                statusMessage = store.l10n.t("渠道变更已保存（如需立即生效可重启网关）", "Channel saved (restart gateway if needed)")
            }
        } catch {
            if store.gatewaySettingsCache.rollbackWrite(to: previous, fence: fence) {
                channels = previous
            }
            errorMessage = error.localizedDescription
        }
    }

    private func saveChannelEnv(_ ch: GatewayChannelItem) async {
        saving = true
        errorMessage = nil
        do {
            let res = try await client.saveMessagingChannelConfig(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, channel: ch.id, enabled: nil, env: envInputs, clearEnv: [], proxy: account.proxy)
            editingChannel = nil
            statusMessage = (res.hotServed == true || res.live?.applied == true)
                ? store.l10n.t("渠道凭据已热加载", "Channel credentials hot-reloaded")
                : store.l10n.t("渠道凭据已保存（可能需要重启网关生效）", "Credentials saved (gateway restart may be required)")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func testChannel(_ channelId: String) async {
        errorMessage = nil
        do {
            testResults[channelId] = try await client.testMessagingChannel(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, channel: channelId, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func approve(_ item: PairingItem) async {
        errorMessage = nil
        do {
            try await client.approvePairing(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, platform: item.platform, requestId: item.requestId, code: item.code, proxy: account.proxy)
            statusMessage = store.l10n.t("已批准配对请求", "Pairing approved")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revoke(_ item: PairingItem) async {
        errorMessage = nil
        do {
            try await client.revokePairing(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, platform: item.platform, userId: item.userId, proxy: account.proxy)
            statusMessage = store.l10n.t("已撤销配对授权", "Pairing revoked")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func openQR(_ platform: ChannelQRPlatform) {
        qrStatus = nil
        qrBotName = ""
        qrAllowedUsers = ""
        qrPlatform = platform
    }

    private func startQR(_ platform: ChannelQRPlatform) async {
        errorMessage = nil
        do {
            let st = try await client.startChannelQROnboarding(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, platform: platform, mode: "bot", allowedUsers: qrAllowedUsers, resetSession: false, botName: qrBotName.isEmpty ? nil : qrBotName, proxy: account.proxy)
            qrStatus = st
            qrPollTask?.cancel()
            qrPollTask = Task {
                for _ in 0..<90 {
                    guard !Task.isCancelled else { return }
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    guard !Task.isCancelled else { return }
                    if let updated = try? await client.getChannelQROnboardingStatus(accountId: account.id, baseURL: account.baseURL, platform: platform, pairingId: st.pairingId, proxy: account.proxy) {
                        qrStatus = updated
                        if ["connected", "ready", "completed", "error", "expired"].contains(updated.status.lowercased()) {
                            return
                        }
                    }
                }
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func applyQR(_ platform: ChannelQRPlatform, pairingId: String) async {
        errorMessage = nil
        let ids = qrAllowedUsers.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        do {
            let res = try await client.applyChannelQROnboarding(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, platform: platform, pairingId: pairingId, allowedUserIds: ids, mode: "bot", allowedUsers: qrAllowedUsers, proxy: account.proxy)
            statusMessage = res.detail ?? store.l10n.t("扫码引导配置已应用", "QR onboarding applied")
            await closeQR(cancelRemote: false)
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func closeQR(cancelRemote: Bool) async {
        qrPollTask?.cancel()
        qrPollTask = nil
        if cancelRemote, let plat = qrPlatform, let pid = qrStatus?.pairingId {
            try? await client.cancelChannelQROnboarding(accountId: account.id, baseURL: account.baseURL, platform: plat, pairingId: pid, proxy: account.proxy)
        }
        qrStatus = nil
        qrPlatform = nil
    }
}

// MARK: - 6D.3 Webhooks & MoA Presets Pane

struct WebhooksAndMoAPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardCronChannelsOpsGatewayProtocol

    @State private var webhooksView: WebhooksView?
    @State private var moaConfig: MoAConfig?
    @State private var selectedPresetKey: String = ""
    @State private var loading = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    @State private var showCreateWebhook = false
    @State private var webhookDraft = WebhookDraft()
    @State private var webhookEventsText = ""

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text(l.t("Webhooks 订阅与 MoA 混合专家预设", "Webhooks & Mixture-of-Agents (MoA)"))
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
                        .foregroundStyle(Color.red)
                }
                if let statusMessage {
                    Label(statusMessage, systemImage: "checkmark.circle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(Color.green)
                }

                // Webhooks section
                GroupBox(l.t("Webhook 订阅", "Webhook Subscriptions")) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            if let wv = webhooksView {
                                Text(wv.enabled ? l.t("已启用 · \(wv.baseUrl)", "Enabled · \(wv.baseUrl)") : l.t("网关 Webhook 尚未启用", "Webhooks disabled"))
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(wv.enabled ? Color.green : Color.secondary)
                                if !wv.enabled {
                                    Button(l.t("启用 Webhooks", "Enable Webhooks")) {
                                        Task { await enableHooks() }
                                    }
                                    .controlSize(.small)
                                }
                            }
                            Spacer()
                            Button {
                                webhookDraft = WebhookDraft()
                                webhookEventsText = ""
                                showCreateWebhook = true
                            } label: {
                                Label(l.t("新建 Webhook", "New Webhook"), systemImage: "plus")
                            }
                            .controlSize(.small)
                        }

                        if let subs = webhooksView?.subscriptions, !subs.isEmpty {
                            ForEach(subs) { sub in
                                HStack(alignment: .top, spacing: 10) {
                                    Toggle("", isOn: Binding(
                                        get: { sub.enabled },
                                        set: { nextVal in
                                            Task { await toggleWebhook(sub.name, enabled: nextVal) }
                                        }
                                    ))
                                    .labelsHidden()
                                    .toggleStyle(.switch)
                                    .controlSize(.small)

                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(sub.name).font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                                            if sub.secretSet {
                                                Text("HMAC").font(.system(size: 10)).foregroundStyle(Color.green)
                                            }
                                        }
                                        if !sub.url.isEmpty {
                                            Text(sub.url).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Color.secondary).textSelection(.enabled)
                                        }
                                        if !sub.events.isEmpty {
                                            Text("events: \(sub.events.joined(separator: ", "))").font(.system(size: 10.5)).foregroundStyle(Color.secondary)
                                        }
                                    }
                                    Spacer()
                                    Button(role: .destructive) {
                                        Task { await removeWebhook(sub.name) }
                                    } label: {
                                        Image(systemName: "trash")
                                    }
                                    .controlSize(.small)
                                }
                                Divider()
                            }
                        } else {
                            Text(l.t("暂无 Webhook 订阅。", "No webhook subscriptions."))
                                .font(.system(size: 12))
                                .foregroundStyle(Color.secondary)
                        }
                    }
                    .padding(6)
                }

                // MoA Presets editor
                if var cfg = moaConfig {
                    GroupBox(l.t("MoA（Mixture-of-Agents）预设配置", "MoA Presets Configuration")) {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(spacing: 10) {
                                Toggle(l.t("启用 MoA", "Enable MoA"), isOn: Binding(
                                    get: { cfg.topLevel.enabled },
                                    set: { val in
                                        cfg.topLevel.enabled = val
                                        moaConfig = cfg
                                    }
                                ))
                                Spacer()
                                let presetKeys = Array(cfg.presets.keys).sorted()
                                if !presetKeys.isEmpty {
                                    Picker(l.t("预设", "Preset"), selection: $selectedPresetKey) {
                                        Text(l.t("顶层默认配置", "Top-level")).tag("")
                                        ForEach(presetKeys, id: \.self) { k in
                                            Text(k).tag(k)
                                        }
                                    }
                                    .frame(width: 220)
                                    .controlSize(.small)
                                }
                                Button(l.t("保存 MoA 配置", "Save MoA")) {
                                    Task { await saveMoA() }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(saving)
                            }

                            moaPresetEditor(presetBinding: activeMoAPresetBinding, l: l)
                        }
                        .padding(6)
                    }
                }
            }
            .padding(16)
        }
        .task { await loadAll(force: false) }
        .sheet(isPresented: $showCreateWebhook) { createWebhookSheet(l: l) }
    }

    private var activeMoAPresetBinding: Binding<MoAPreset> {
        Binding(
            get: {
                guard let cfg = moaConfig else { return MoAPreset() }
                if !selectedPresetKey.isEmpty, let p = cfg.presets[selectedPresetKey] {
                    return p
                }
                return cfg.topLevel
            },
            set: { updated in
                guard var cfg = moaConfig else { return }
                if !selectedPresetKey.isEmpty {
                    cfg.presets[selectedPresetKey] = updated
                } else {
                    cfg.topLevel = updated
                }
                moaConfig = cfg
            }
        )
    }

    @ViewBuilder
    private func moaPresetEditor(presetBinding: Binding<MoAPreset>, l: L10n) -> some View {
        let preset = presetBinding.wrappedValue
        VStack(alignment: .leading, spacing: 8) {
            Text(l.t("聚合模型（Aggregator）", "Aggregator Slot"))
                .font(.system(size: 12, weight: .semibold))
            HStack(spacing: 8) {
                TextField("Provider", text: Binding(
                    get: { preset.aggregator.provider },
                    set: { var p = preset; p.aggregator.provider = $0; presetBinding.wrappedValue = p }
                ))
                .textFieldStyle(.roundedBorder).controlSize(.small)
                TextField("Model", text: Binding(
                    get: { preset.aggregator.model },
                    set: { var p = preset; p.aggregator.model = $0; presetBinding.wrappedValue = p }
                ))
                .textFieldStyle(.roundedBorder).controlSize(.small)
                TextField("Reasoning", text: Binding(
                    get: { preset.aggregator.reasoningEffort },
                    set: { var p = preset; p.aggregator.reasoningEffort = $0; presetBinding.wrappedValue = p }
                ))
                .textFieldStyle(.roundedBorder).controlSize(.small).frame(width: 110)
            }

            HStack {
                Text(l.t("参考模型槽位 (\(preset.referenceModels.count))", "Reference Model Slots (\(preset.referenceModels.count))"))
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Button {
                    var p = preset
                    p.referenceModels.append(MoAModelSlot())
                    presetBinding.wrappedValue = p
                } label: {
                    Label(l.t("新增槽位", "Add Slot"), systemImage: "plus")
                }
                .controlSize(.mini)
            }

            ForEach(Array(preset.referenceModels.enumerated()), id: \.element.id) { idx, slot in
                HStack(spacing: 6) {
                    Toggle("", isOn: Binding(
                        get: { slot.enabled },
                        set: { val in var p = preset; p.referenceModels[idx].enabled = val; presetBinding.wrappedValue = p }
                    ))
                    .labelsHidden().toggleStyle(.switch).controlSize(.mini)

                    TextField("Provider", text: Binding(
                        get: { slot.provider },
                        set: { val in var p = preset; p.referenceModels[idx].provider = val; presetBinding.wrappedValue = p }
                    ))
                    .textFieldStyle(.roundedBorder).controlSize(.small)

                    TextField("Model", text: Binding(
                        get: { slot.model },
                        set: { val in var p = preset; p.referenceModels[idx].model = val; presetBinding.wrappedValue = p }
                    ))
                    .textFieldStyle(.roundedBorder).controlSize(.small)

                    Button(role: .destructive) {
                        var p = preset
                        p.referenceModels.remove(at: idx)
                        presetBinding.wrappedValue = p
                    } label: {
                        Image(systemName: "minus.circle")
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    @ViewBuilder
    private func createWebhookSheet(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(l.t("新建 Webhook 订阅", "New Webhook Subscription")).font(.system(size: 14, weight: .semibold))
            TextField(l.t("名称（如 github-pr）", "Name (e.g. github-pr)"), text: $webhookDraft.name).textFieldStyle(.roundedBorder)
            TextField(l.t("描述（可选）", "Description (optional)"), text: $webhookDraft.description).textFieldStyle(.roundedBorder)
            TextField(l.t("事件列表（逗号分隔，如 push, pull_request）", "Events (comma-separated)"), text: $webhookEventsText).textFieldStyle(.roundedBorder)
            TextField(l.t("投递目标（如 local / telegram）", "Deliver target"), text: $webhookDraft.deliver).textFieldStyle(.roundedBorder)
            SecureField(l.t("HMAC Secret（可选，提交后脱敏）", "HMAC Secret (optional)"), text: $webhookDraft.secret).textFieldStyle(.roundedBorder)
            Text(l.t("触发提示词（Prompt）", "Prompt")).font(.system(size: 12))
            TextEditor(text: $webhookDraft.prompt)
                .font(.system(size: 12, design: .monospaced))
                .frame(height: 80)
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { showCreateWebhook = false }
                Button(l.t("创建", "Create")) {
                    Task { await submitWebhook() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(saving || webhookDraft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(16)
        .frame(width: 500)
    }

    private func loadAll(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: WebhooksView, needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .webhooks,
            loginVersion: loginVersion
        ) {
            webhooksView = cached.value
            if !cached.needsRevalidate && moaConfig != nil { return }
        }
        loading = true
        errorMessage = nil
        let wf = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .webhooks, loginVersion: loginVersion)
        if let wv = try? await client.listWebhooks(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy) {
            if store.gatewaySettingsCache.commitRead(wv, fence: wf) { webhooksView = wv }
        }
        let mf = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .moa, loginVersion: loginVersion)
        if let mc = try? await client.getMoAConfig(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy) {
            if store.gatewaySettingsCache.commitRead(mc, fence: mf) {
                moaConfig = mc
                if !mc.activePreset.isEmpty && mc.presets[mc.activePreset] != nil {
                    selectedPresetKey = mc.activePreset
                }
            }
        }
        loading = false
    }

    private func enableHooks() async {
        errorMessage = nil
        do {
            let res = try await client.enableWebhooks(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            statusMessage = res.needsRestart
                ? store.l10n.t("Webhooks 已启用（需重启网关生效）", "Webhooks enabled (gateway restart required)")
                : store.l10n.t("Webhooks 已启用", "Webhooks enabled")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func submitWebhook() async {
        saving = true
        errorMessage = nil
        var d = webhookDraft
        d.events = webhookEventsText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        do {
            _ = try await client.createWebhook(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, draft: d, proxy: account.proxy)
            showCreateWebhook = false
            statusMessage = store.l10n.t("Webhook 已创建", "Webhook created")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func toggleWebhook(_ name: String, enabled: Bool) async {
        errorMessage = nil
        do {
            _ = try await client.toggleWebhookEnabled(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: name, enabled: enabled, proxy: account.proxy)
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func removeWebhook(_ name: String) async {
        errorMessage = nil
        do {
            try await client.deleteWebhook(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, name: name, proxy: account.proxy)
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveMoA() async {
        guard let cfg = moaConfig else { return }
        saving = true
        errorMessage = nil
        do {
            moaConfig = try await client.saveMoAConfig(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, config: cfg, proxy: account.proxy)
            statusMessage = store.l10n.t("MoA 配置已保存", "MoA configuration saved")
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}

// MARK: - 6D.4 Operations, Online Update & Log Viewer Pane

struct OperationsAndLogsPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardCronChannelsOpsGatewayProtocol
    let actionClient: any DashboardSkillsToolsMCPGatewayProtocol

    enum SubTab: String, CaseIterable, Identifiable {
        case monitor
        case updates
        case logs
        var id: String { rawValue }
    }

    @State private var subTab: SubTab = .monitor
    @State private var stats: SystemStats?
    @State private var issues: [ConfigIssue] = []
    @State private var curator: CuratorStatus?
    @State private var loading = false
    @State private var busyAction = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?
    @State private var latestBackupArchive: String?
    @State private var confirmRestart = false

    // Shared action output viewer
    @State private var actionStatus: GatewayActionStatus?
    @State private var actionPollTask: Task<Void, Never>?

    // Online update lifecycle
    @State private var updateCheck: BackendUpdateCheck?
    @State private var activeWork: UpdateActiveWorkView?
    @State private var updateReceipt: UpdateReceiptView?
    @State private var activeUpdateActionId: String?

    // Log viewer
    @State private var logFile = "agent"
    @State private var logLevel = "ALL"
    @State private var logComponent = "all"
    @State private var logSearch = ""
    @State private var logView: GatewayLogsView?

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("系统运维、在线更新与实时日志", "Operations, Online Update & Logs"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Picker("", selection: $subTab) {
                    Text(l.t("监控与诊断", "Monitor & Ops")).tag(SubTab.monitor)
                    Text(l.t("在线更新", "Updates")).tag(SubTab.updates)
                    Text(l.t("日志查看器", "Log Viewer")).tag(SubTab.logs)
                }
                .pickerStyle(.segmented)
                .frame(width: 280)
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)

            if let errorMessage {
                Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(Color.red)
                    .padding(.horizontal, 16)
            }
            if let statusMessage {
                Label(statusMessage, systemImage: "checkmark.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(Color.green)
                    .padding(.horizontal, 16)
            }

            switch subTab {
            case .monitor:
                monitorTab(l: l)
            case .updates:
                updatesTab(l: l)
            case .logs:
                logsTab(l: l)
            }
        }
        .task { await loadMonitor(force: false) }
        .onChange(of: subTab) { _, next in
            if next == .updates && updateCheck == nil {
                Task { await refreshUpdateOverview(forceCheck: false) }
            } else if next == .logs && logView == nil {
                Task { await loadLogs() }
            }
        }
        .onDisappear {
            actionPollTask?.cancel()
            actionPollTask = nil
        }
        .confirmationDialog(
            l.t("确认重启远程 Hermes 网关？进行中的对话连接会短暂中断。", "Restart Hermes gateway? Active streams will briefly disconnect."),
            isPresented: $confirmRestart
        ) {
            Button(l.t("确认重启", "Confirm Restart"), role: .destructive) {
                Task { await performRestart() }
            }
            Button(l.t("取消", "Cancel"), role: .cancel) {}
        }
    }

    @ViewBuilder
    private func monitorTab(l: L10n) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // System stats card
                GroupBox(l.t("系统资源监控", "System Resource Monitor")) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            if let s = stats {
                                Text("\(s.hostname) · \(s.platformLabel ?? s.platform) (\(s.arch)) · Hermes \(s.hermesVersion) · Python \(s.pythonVersion)")
                                    .font(.system(size: 11.5, design: .monospaced))
                            }
                            Spacer()
                            Button(l.t("刷新", "Refresh")) {
                                Task { await loadMonitor(force: true) }
                            }
                            .controlSize(.small)
                            .disabled(loading)
                        }
                        if let s = stats {
                            HStack(spacing: 16) {
                                metricPill(title: "CPU", value: s.cpuPercent.map { String(format: "%.1f%% (%d cores)", $0, s.cpuCount) } ?? "\(s.cpuCount) cores")
                                if let mem = s.memory {
                                    metricPill(title: l.t("内存", "Memory"), value: String(format: "%.1f%% (%@)", mem.percent, formatBytes(mem.used)))
                                }
                                if let disk = s.disk {
                                    metricPill(title: l.t("磁盘", "Disk"), value: String(format: "%.1f%% (%@ free)", disk.percent, formatBytes(disk.free)))
                                }
                                if let proc = s.process {
                                    metricPill(title: "PID \(proc.pid)", value: "RSS \(formatBytes(proc.rss)) · \(proc.numThreads) thr")
                                }
                            }
                        }
                    }
                    .padding(6)
                }

                // Config validation issues
                if !issues.isEmpty {
                    GroupBox(l.t("配置校验告警 (\(issues.count))", "Config Validation Issues (\(issues.count))")) {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(issues) { issue in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("[\(issue.severity.uppercased())] \(issue.message)")
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundStyle(issue.severity == "error" ? Color.red : Color.orange)
                                    if let hint = issue.hint {
                                        Text(hint).font(.system(size: 11)).foregroundStyle(Color.secondary)
                                    }
                                }
                            }
                        }
                        .padding(6)
                    }
                }

                // Curator status & controls
                if let cur = curator {
                    GroupBox(l.t("记忆整理器（Curator）", "Memory Curator")) {
                        HStack(spacing: 12) {
                            Toggle(l.t("暂停自动整理", "Paused"), isOn: Binding(
                                get: { cur.paused },
                                set: { next in Task { await setCuratorPaused(next) } }
                            ))
                            .controlSize(.small)
                            if let hrs = cur.intervalHours {
                                Text(l.t("周期 \(Int(hrs))h", "Interval \(Int(hrs))h"))
                                    .font(.system(size: 11))
                                    .foregroundStyle(Color.secondary)
                            }
                            if let last = cur.lastRunAt {
                                Text("\(l.t("上次", "Last")): \(last)")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(Color.secondary)
                            }
                            Spacer()
                            Button(l.t("立即整理", "Run Curator Now")) {
                                Task { await runCurator() }
                            }
                            .controlSize(.small)
                            .disabled(busyAction)
                        }
                        .padding(6)
                    }
                }

                // Diagnostics, Backup & Gateway Restart
                GroupBox(l.t("诊断、备份与维护操作", "Diagnostics, Backup & Maintenance")) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Button(l.t("环境诊断 (Doctor)", "Run Doctor")) {
                                Task { await triggerOpsAction { try await client.runDoctor(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy) } }
                            }
                            .controlSize(.small)
                            .disabled(busyAction)

                            Button(l.t("安全审计", "Security Audit")) {
                                Task { await triggerOpsAction { try await client.runSecurityAudit(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy) } }
                            }
                            .controlSize(.small)
                            .disabled(busyAction)

                            Button(l.t("创建备份", "Create Backup")) {
                                Task { await createBackup() }
                            }
                            .controlSize(.small)
                            .disabled(busyAction)

                            if let arch = latestBackupArchive {
                                Button(l.t("下载备份…", "Download Backup…")) {
                                    Task { await saveBackupArchive(arch) }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                            }

                            Spacer()

                            Button(l.t("重启网关", "Restart Gateway"), role: .destructive) {
                                confirmRestart = true
                            }
                            .controlSize(.small)
                            .disabled(busyAction)
                        }

                        if let st = actionStatus {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    if st.running { ProgressView().controlSize(.small) }
                                    Text("\(st.name) · \(st.running ? l.t("运行中…", "Running…") : "exit \(st.exitCode ?? 0)")")
                                        .font(.system(size: 11.5, weight: .semibold))
                                    Spacer()
                                }
                                if !st.lines.isEmpty {
                                    ScrollView {
                                        Text(st.lines.suffix(40).joined(separator: "\n"))
                                            .font(.system(size: 10.5, design: .monospaced))
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .textSelection(.enabled)
                                    }
                                    .frame(maxHeight: 160)
                                    .padding(6)
                                    .background(Color.primary.opacity(0.04))
                                    .clipShape(RoundedRectangle(cornerRadius: 6))
                                }
                            }
                        }
                    }
                    .padding(6)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func updatesTab(l: L10n) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                GroupBox(l.t("Hermes 网关在线更新闭环", "Hermes Online Update Lifecycle")) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Button(l.t("检查更新", "Check Updates")) {
                                Task { await refreshUpdateOverview(forceCheck: true) }
                            }
                            .controlSize(.small)
                            .disabled(busyAction)

                            if let uc = updateCheck, uc.canApply {
                                Button(l.t("开始安全更新（等待空闲）", "Start Update")) {
                                    Task { await startUpdate(force: false) }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(busyAction)

                                Button(l.t("强制立即更新", "Force Update")) {
                                    Task { await startUpdate(force: true) }
                                }
                                .controlSize(.small)
                                .disabled(busyAction)
                            }

                            if actionStatus?.name == "hermes-update", actionStatus?.running == true, actionStatus?.canCancel != false {
                                Button(l.t("安全取消更新", "Cancel Update"), role: .destructive) {
                                    Task { await cancelUpdate() }
                                }
                                .controlSize(.small)
                            }
                        }

                        if let uc = updateCheck {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("\(l.t("当前版本", "Current")): \(uc.currentVersion) · \(uc.installMethod)\(uc.branch.map { " · \($0)" } ?? "")")
                                    .font(.system(size: 12, design: .monospaced))
                                Text(uc.updateAvailable
                                     ? l.t("发现可用更新（落后 \(uc.behind ?? 0) 个提交）", "Update available (\(uc.behind ?? 0) commits behind)")
                                     : l.t("已是最新版本", "Up to date"))
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(uc.updateAvailable ? Color.accentColor : Color.green)
                                if let msg = uc.message, !msg.isEmpty {
                                    Text(msg).font(.system(size: 11.5)).foregroundStyle(Color.secondary)
                                }
                            }
                        }

                        if let aw = activeWork, aw.count > 0 {
                            Label(l.t("当前有 \(aw.count) 项活跃任务，更新将等待空闲：\(aw.summaries.joined(separator: "; "))",
                                      "\(aw.count) active tasks running; update waits for idle: \(aw.summaries.joined(separator: "; "))"),
                                  systemImage: "hourglass")
                                .font(.system(size: 11.5))
                                .foregroundStyle(Color.orange)
                        }

                        if let st = actionStatus, st.name == "hermes-update" {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    if st.running { ProgressView().controlSize(.small) }
                                    Text("\(st.waitingForIdle == true ? l.t("等待活跃任务空闲…", "Waiting for idle…") : (st.running ? l.t("正在更新…", "Updating…") : l.t("更新流程结束 (exit \(st.exitCode ?? 0))", "Update finished")))")
                                        .font(.system(size: 12, weight: .medium))
                                }
                                if !st.lines.isEmpty {
                                    ScrollView {
                                        Text(st.lines.suffix(40).joined(separator: "\n"))
                                            .font(.system(size: 10.5, design: .monospaced))
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .textSelection(.enabled)
                                    }
                                    .frame(maxHeight: 150)
                                    .padding(6)
                                    .background(Color.primary.opacity(0.04))
                                    .clipShape(RoundedRectangle(cornerRadius: 6))
                                }
                            }
                        }

                        if let rec = updateReceipt {
                            Divider()
                            Text(l.t("最近一次更新回执（Receipt）", "Latest Update Receipt"))
                                .font(.system(size: 12, weight: .semibold))
                            if let sum = rec.summary {
                                Text("outcome=\(sum.outcome ?? "-") · version=\(sum.postVersion ?? "-") · \(sum.preSha?.prefix(7) ?? "-") → \(sum.postSha?.prefix(7) ?? "-")")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(Color.secondary)
                            }
                            ScrollView {
                                Text(rec.rawPrettyJSON)
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .textSelection(.enabled)
                            }
                            .frame(maxHeight: 130)
                            .padding(6)
                            .background(Color.primary.opacity(0.04))
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                    }
                    .padding(6)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func logsTab(l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Picker("", selection: $logFile) {
                    Text("agent").tag("agent")
                    Text("gateway").tag("gateway")
                    Text("errors").tag("errors")
                }
                .labelsHidden().frame(width: 95).controlSize(.small)

                Picker("", selection: $logLevel) {
                    ForEach(["ALL", "DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"], id: \.self) { lvl in
                        Text(lvl).tag(lvl)
                    }
                }
                .labelsHidden().frame(width: 100).controlSize(.small)

                Picker("", selection: $logComponent) {
                    ForEach(["all", "gateway", "agent", "tools", "cli", "cron", "gui"], id: \.self) { comp in
                        Text(comp).tag(comp)
                    }
                }
                .labelsHidden().frame(width: 95).controlSize(.small)

                TextField(l.t("关键词过滤…", "Search keyword…"), text: $logSearch)
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.small)
                    .onSubmit { Task { await loadLogs() } }

                Button(l.t("加载日志", "Load")) {
                    Task { await loadLogs() }
                }
                .controlSize(.small)
            }
            .padding(.horizontal, 16)

            ScrollView {
                Text(logView?.lines.isEmpty == false ? (logView?.lines.joined(separator: "\n") ?? "") : l.t("暂无匹配日志。", "No matching logs."))
                    .font(.system(size: 11, design: .monospaced))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(10)
            }
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func metricPill(title: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.system(size: 10.5)).foregroundStyle(Color.secondary)
            Text(value).font(.system(size: 12, weight: .semibold, design: .monospaced))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Color.primary.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private func formatBytes(_ bytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(max(0, bytes)), countStyle: .memory)
    }

    private func loadMonitor(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: SystemStats, needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .operations,
            loginVersion: loginVersion
        ) {
            stats = cached.value
            if !cached.needsRevalidate && curator != nil { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .operations, loginVersion: loginVersion)
        if let s = try? await client.getSystemStats(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy) {
            if store.gatewaySettingsCache.commitRead(s, fence: fence) { stats = s }
        }
        issues = (try? await client.getConfigIssues(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)) ?? []
        curator = try? await client.getCuratorStatus(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
        loading = false
    }

    private func setCuratorPaused(_ paused: Bool) async {
        errorMessage = nil
        do {
            let confirmed = try await client.setCuratorPaused(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, paused: paused, proxy: account.proxy)
            curator?.paused = confirmed
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func runCurator() async {
        busyAction = true
        errorMessage = nil
        do {
            let spawn = try await client.runCuratorNow(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            startPolling(actionName: spawn.name, actionId: spawn.actionId)
        } catch {
            errorMessage = error.localizedDescription
        }
        busyAction = false
    }

    private func triggerOpsAction(_ work: () async throws -> OpsActionRunResult) async {
        busyAction = true
        errorMessage = nil
        do {
            let res = try await work()
            if let err = res.error { errorMessage = err }
            else if let msg = res.message { statusMessage = msg }
            startPolling(actionName: res.name, actionId: res.actionId)
        } catch {
            errorMessage = error.localizedDescription
        }
        busyAction = false
    }

    private func createBackup() async {
        busyAction = true
        errorMessage = nil
        do {
            let res = try await client.runBackup(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if let arch = res.archive { latestBackupArchive = arch }
            startPolling(actionName: res.name, actionId: res.actionId)
        } catch {
            errorMessage = error.localizedDescription
        }
        busyAction = false
    }

    private func saveBackupArchive(_ archive: String) async {
        errorMessage = nil
        let expectedLoginVersion = store.currentLoginVersion(for: account.id)
        do {
            let dl = try await client.downloadBackup(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, archive: archive, proxy: account.proxy)
            guard store.currentLoginVersion(for: account.id) == expectedLoginVersion else {
                throw HermesError(message: store.l10n.t("Hermes 连接已更改，已取消保存", "Hermes connection changed; save cancelled"), statusCode: 409)
            }
            let panel = NSSavePanel()
            panel.nameFieldStringValue = dl.filename
            let resp = await panel.begin()
            guard resp == .OK, let url = panel.url else { return }
            try WorkspaceFileAtomicWriter.writeAtomically(data: dl.data, to: url)
            statusMessage = store.l10n.t("备份已保存至 \(url.lastPathComponent)", "Backup saved to \(url.lastPathComponent)")
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func performRestart() async {
        busyAction = true
        errorMessage = nil
        do {
            let res = try await client.restartGateway(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            statusMessage = res.message ?? store.l10n.t("已触发网关重启", "Gateway restart triggered")
        } catch {
            errorMessage = error.localizedDescription
        }
        busyAction = false
    }

    private func refreshUpdateOverview(forceCheck: Bool) async {
        busyAction = true
        errorMessage = nil
        do {
            updateCheck = try await client.checkHermesUpdate(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, force: forceCheck, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
        activeWork = try? await client.getHermesUpdateActiveWork(accountId: account.id, baseURL: account.baseURL, proxy: account.proxy)
        updateReceipt = try? await client.getHermesUpdateReceipt(accountId: account.id, baseURL: account.baseURL, proxy: account.proxy)
        busyAction = false
    }

    private func startUpdate(force: Bool) async {
        busyAction = true
        errorMessage = nil
        do {
            let res = try await client.startHermesUpdate(accountId: account.id, baseURL: account.baseURL, force: force, escalate: false, actionId: nil, proxy: account.proxy)
            activeUpdateActionId = res.actionId
            startPolling(actionName: res.name, actionId: res.actionId)
        } catch {
            errorMessage = error.localizedDescription
        }
        busyAction = false
    }

    private func cancelUpdate() async {
        errorMessage = nil
        do {
            let res = try await client.cancelHermesUpdate(accountId: account.id, baseURL: account.baseURL, actionId: activeUpdateActionId, proxy: account.proxy)
            statusMessage = res.cancelled ? store.l10n.t("已请求安全取消更新", "Update cancellation requested") : store.l10n.t("更新无法取消", "Update could not be cancelled")
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func loadLogs() async {
        errorMessage = nil
        do {
            logView = try await client.readGatewayLogs(
                accountId: account.id,
                baseURL: account.baseURL,
                profile: bot.profileName,
                file: logFile,
                lines: 200,
                level: logLevel == "ALL" ? nil : logLevel,
                component: logComponent == "all" ? nil : logComponent,
                search: logSearch.isEmpty ? nil : logSearch,
                proxy: account.proxy
            )
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func startPolling(actionName: String, actionId: String?) {
        actionPollTask?.cancel()
        actionPollTask = Task {
            for _ in 0..<180 {
                guard !Task.isCancelled else { return }
                do {
                    let st = try await actionClient.getGatewayActionStatus(accountId: account.id, baseURL: account.baseURL, name: actionName, lines: 120, actionId: actionId, proxy: account.proxy)
                    actionStatus = st
                    if let arch = st.archive, !arch.isEmpty { latestBackupArchive = arch }
                    if !st.running {
                        if actionName == "hermes-update" {
                            updateReceipt = try? await client.getHermesUpdateReceipt(accountId: account.id, baseURL: account.baseURL, proxy: account.proxy)
                        }
                        return
                    }
                } catch {
                    return
                }
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
    }
}
