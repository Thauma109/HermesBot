import AppKit
import HermesCore
import SwiftUI

// MARK: - 6C.1 Memory & Persona Pane

struct MemoryAndPersonaPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardMemoryApprovalsWorkspaceGatewayProtocol
    let profileClient: any DashboardSkillsToolsMCPGatewayProtocol

    enum SubTab: String, CaseIterable, Identifiable {
        case persona
        case filesAndNodes
        case providers
        var id: String { rawValue }
    }

    @State private var subTab: SubTab = .persona
    @State private var overview: MemoryOverview?
    @State private var soul: ProfileSoulView?
    @State private var soulDraft = ""
    @State private var descDraft = ""
    @State private var memoryDraft = ""
    @State private var userDraft = ""
    @State private var loading = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    // Profile lifecycle controls
    @State private var renameDraft = ""
    @State private var exportOutputPath = ""
    @State private var importArchivePath = ""
    @State private var importTargetName = ""

    // Learning node editor
    @State private var editingNode: LearningNodeContent?
    @State private var nodeDraftContent = ""

    // Memory provider declared config & setup
    @State private var inspectingProvider: String?
    @State private var providerConfig: MemoryProviderConfigView?
    @State private var providerFieldDrafts: [String: String] = [:]
    @State private var setupResult: MemoryProviderSetupResult?
    @State private var confirmResetTarget: MemoryResetTarget?

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(l.t("记忆与人格", "Memory & Persona"))
                    .font(.system(size: 15, weight: .semibold))
                Spacer()
                Picker("", selection: $subTab) {
                    Text(l.t("人格与 Profile", "Persona & Profile")).tag(SubTab.persona)
                    Text(l.t("记忆文件与学习节点", "Files & Learning")).tag(SubTab.filesAndNodes)
                    Text(l.t("记忆供应商与压缩", "Providers & Context")).tag(SubTab.providers)
                }
                .pickerStyle(.segmented)
                .frame(width: 340)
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
            case .persona:
                personaTab(l: l)
            case .filesAndNodes:
                filesAndNodesTab(l: l)
            case .providers:
                providersTab(l: l)
            }
        }
        .task { await loadAll(force: false) }
        .sheet(item: Binding(
            get: { editingNode.map { IdentifiableLearningNode(node: $0) } },
            set: { if $0 == nil { editingNode = nil } }
        )) { item in
            learningNodeSheet(node: item.node, l: l)
        }
        .confirmationDialog(
            l.t("确认重置记忆？此操作不可撤销。", "Reset memory? This action cannot be undone."),
            isPresented: Binding(
                get: { confirmResetTarget != nil },
                set: { if !$0 { confirmResetTarget = nil } }
            )
        ) {
            if let target = confirmResetTarget {
                Button(l.t("确认重置 (\(target.rawValue))", "Confirm Reset (\(target.rawValue))"), role: .destructive) {
                    Task { await performReset(target) }
                }
            }
            Button(l.t("取消", "Cancel"), role: .cancel) { confirmResetTarget = nil }
        }
    }

    @ViewBuilder
    private func personaTab(l: L10n) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                GroupBox(l.t("人格定义（SOUL.md）与 Profile 描述", "Persona (SOUL.md) & Profile Description")) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            TextField(l.t("Profile 简短描述…", "Profile description…"), text: $descDraft)
                                .textFieldStyle(.roundedBorder)
                                .controlSize(.small)
                            Button(l.t("AI 自动生成描述", "Auto Describe")) {
                                Task { await runAutoDescribe() }
                            }
                            .controlSize(.small)
                            .disabled(saving)
                        }
                        TextEditor(text: $soulDraft)
                            .font(.system(size: 12, design: .monospaced))
                            .frame(minHeight: 210)
                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
                        HStack {
                            Spacer()
                            Button(l.t("刷新", "Refresh")) {
                                Task { await loadAll(force: true) }
                            }
                            .controlSize(.small)
                            Button(l.t("保存人格与描述", "Save Persona")) {
                                Task { await saveSoul() }
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(saving)
                        }
                    }
                    .padding(6)
                }

                GroupBox(l.t("Profile 重命名、导出与导入", "Profile Rename, Export & Import")) {
                    VStack(alignment: .leading, spacing: 10) {
                        if bot.profileName != "default" {
                            HStack(spacing: 8) {
                                TextField(l.t("新 Profile 名称", "New profile name"), text: $renameDraft)
                                    .textFieldStyle(.roundedBorder)
                                    .controlSize(.small)
                                Button(l.t("重命名 Profile", "Rename")) {
                                    Task { await performRenameProfile() }
                                }
                                .controlSize(.small)
                                .disabled(saving || renameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        } else {
                            Text(l.t("default Profile 不支持重命名或删除。", "The default profile cannot be renamed or deleted."))
                                .font(.system(size: 11.5))
                                .foregroundStyle(Color.secondary)
                        }
                        Divider()
                        HStack(spacing: 8) {
                            TextField(l.t("导出归档路径（留空由网关默认）", "Export archive path (optional)"), text: $exportOutputPath)
                                .textFieldStyle(.roundedBorder)
                                .controlSize(.small)
                            Button(l.t("导出当前 Profile", "Export Profile")) {
                                Task { await performExportProfile() }
                            }
                            .controlSize(.small)
                            .disabled(saving)
                        }
                        HStack(spacing: 8) {
                            TextField(l.t("导入归档路径（网关端路径）", "Import archive path (gateway path)"), text: $importArchivePath)
                                .textFieldStyle(.roundedBorder)
                                .controlSize(.small)
                            TextField(l.t("目标名（可选）", "Target name (optional)"), text: $importTargetName)
                                .textFieldStyle(.roundedBorder)
                                .controlSize(.small)
                                .frame(width: 150)
                            Button(l.t("导入 Profile", "Import Profile")) {
                                Task { await performImportProfile() }
                            }
                            .controlSize(.small)
                            .disabled(saving || importArchivePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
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
    private func filesAndNodesTab(l: L10n) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let ov = overview {
                    GroupBox(l.t("内置记忆文件（MEMORY.md / USER.md）", "Built-in Memory Files (MEMORY.md / USER.md)")) {
                        VStack(alignment: .leading, spacing: 10) {
                            if !ov.filesEditable {
                                Text(l.t("当前 Profile 使用 SSH 后端或只读权限，暂不支持直接写入内置记忆文件。", "Memory files are read-only for this profile (SSH backend or restricted permissions)."))
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(Color.orange)
                            }
                            Text("MEMORY.md (\(ov.memoryBytes) B)")
                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            TextEditor(text: $memoryDraft)
                                .font(.system(size: 11.5, design: .monospaced))
                                .frame(height: 120)
                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
                            HStack {
                                Button(l.t("重置 MEMORY.md", "Reset MEMORY"), role: .destructive) {
                                    confirmResetTarget = .memory
                                }
                                .controlSize(.small)
                                Spacer()
                                Button(l.t("保存 MEMORY.md", "Save MEMORY.md")) {
                                    Task { await saveMemory(.memory) }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(saving || !ov.filesEditable)
                            }

                            Divider()

                            Text("USER.md (\(ov.userBytes) B)")
                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            TextEditor(text: $userDraft)
                                .font(.system(size: 11.5, design: .monospaced))
                                .frame(height: 120)
                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
                            HStack {
                                Button(l.t("重置 USER.md", "Reset USER"), role: .destructive) {
                                    confirmResetTarget = .user
                                }
                                .controlSize(.small)
                                Button(l.t("重置全部记忆", "Reset All"), role: .destructive) {
                                    confirmResetTarget = .all
                                }
                                .controlSize(.small)
                                Spacer()
                                Button(l.t("保存 USER.md", "Save USER.md")) {
                                    Task { await saveMemory(.user) }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(saving || !ov.filesEditable)
                            }
                        }
                        .padding(6)
                    }

                    GroupBox(l.t("学习节点 (\(ov.learningNodes.count))", "Learning Nodes (\(ov.learningNodes.count))")) {
                        VStack(alignment: .leading, spacing: 8) {
                            if let lErr = ov.learningError {
                                Text(lErr)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(Color.orange)
                            }
                            if ov.learningNodes.isEmpty {
                                Text(l.t("暂无学习节点。", "No learning nodes."))
                                    .font(.system(size: 12))
                                    .foregroundStyle(Color.secondary)
                            } else {
                                ForEach(ov.learningNodes) { node in
                                    HStack(alignment: .top, spacing: 8) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 6) {
                                                Text(node.title)
                                                    .font(.system(size: 12.5, weight: .semibold))
                                                Text(node.kind)
                                                    .font(.system(size: 10))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1)
                                                    .background(Color.accentColor.opacity(0.12))
                                                    .clipShape(Capsule())
                                            }
                                            if let summary = node.summary, !summary.isEmpty {
                                                Text(summary)
                                                    .font(.system(size: 11))
                                                    .foregroundStyle(Color.secondary)
                                                    .lineLimit(2)
                                            }
                                        }
                                        Spacer()
                                        if node.editable {
                                            Button(l.t("编辑", "Edit")) {
                                                Task { await openLearningNode(node.id) }
                                            }
                                            .controlSize(.small)
                                            Button(role: .destructive) {
                                                Task { await removeLearningNode(node.id) }
                                            } label: {
                                                Image(systemName: "trash")
                                            }
                                            .controlSize(.small)
                                        }
                                    }
                                    Divider()
                                }
                            }
                        }
                        .padding(6)
                    }
                } else if loading {
                    HStack { Spacer(); ProgressView(); Spacer() }.padding(24)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func providersTab(l: L10n) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let ov = overview {
                    GroupBox(l.t("记忆供应商（当前：\(ov.active)）", "Memory Provider (Active: \(ov.active))")) {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(l.t("内置记忆（built-in）", "Built-in Memory"))
                                    .font(.system(size: 12.5, weight: .semibold))
                                Spacer()
                                if ov.active == "built-in" || ov.active == "builtin" || ov.active.isEmpty {
                                    Text(l.t("当前激活", "Active"))
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(Color.green)
                                } else {
                                    Button(l.t("切换为内置", "Use Built-in")) {
                                        Task { await switchProvider("") }
                                    }
                                    .controlSize(.small)
                                    .disabled(saving)
                                }
                            }
                            Divider()
                            ForEach(ov.providers) { prov in
                                HStack(alignment: .top, spacing: 10) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(prov.label ?? prov.name)
                                                .font(.system(size: 12.5, weight: .semibold))
                                            Text(prov.name)
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundStyle(Color.secondary)
                                            if let status = prov.status {
                                                Text(status)
                                                    .font(.system(size: 10))
                                                    .foregroundStyle(Color.secondary)
                                            }
                                        }
                                        if let desc = prov.description {
                                            Text(desc)
                                                .font(.system(size: 11))
                                                .foregroundStyle(Color.secondary)
                                        }
                                        if let err = prov.error {
                                            Text(err)
                                                .font(.system(size: 11))
                                                .foregroundStyle(Color.orange)
                                        }
                                    }
                                    Spacer()
                                    HStack(spacing: 6) {
                                        Button(l.t("配置与依赖", "Configure")) {
                                            Task { await loadProviderConfig(prov.name) }
                                        }
                                        .controlSize(.small)

                                        if ov.active == prov.name {
                                            Text(l.t("当前激活", "Active"))
                                                .font(.system(size: 11, weight: .medium))
                                                .foregroundStyle(Color.green)
                                        } else {
                                            Button(l.t("启用", "Activate")) {
                                                Task { await switchProvider(prov.name) }
                                            }
                                            .controlSize(.small)
                                            .disabled(saving)
                                        }
                                    }
                                }
                                Divider()
                            }
                        }
                        .padding(6)
                    }
                }

                if let cfg = providerConfig {
                    GroupBox(l.t("供应商配置：\(cfg.label)", "Provider Config: \(cfg.label)")) {
                        VStack(alignment: .leading, spacing: 10) {
                            ForEach(cfg.fields.filter { $0.isVisible(given: providerFieldDrafts) }) { field in
                                memoryProviderFieldRow(field, l: l)
                            }
                            HStack(spacing: 8) {
                                if let setup = cfg.setup, setup.supported {
                                    Button(l.t("安装依赖 / 初始化", "Run Setup / Install Deps")) {
                                        Task { await runProviderSetup(cfg) }
                                    }
                                    .controlSize(.small)
                                    .disabled(saving)
                                }
                                Spacer()
                                Button(l.t("保存供应商配置", "Save Provider Config")) {
                                    Task { await saveProviderConfig(cfg) }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(saving)
                            }
                            if let setupInfo = cfg.setup, let detail = setupInfo.detail ?? setupInfo.packageName {
                                Text(detail)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(Color.secondary)
                            }
                            if let sr = setupResult {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(sr.ok ? l.t("初始化完成", "Setup Succeeded") : (sr.error ?? l.t("初始化失败", "Setup Failed")))
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .foregroundStyle(sr.ok ? Color.green : Color.red)
                                    if !sr.output.isEmpty {
                                        ScrollView {
                                            Text(sr.output)
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .frame(maxWidth: .infinity, alignment: .leading)
                                                .textSelection(.enabled)
                                        }
                                        .frame(maxHeight: 140)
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

                // Embedded memory & compression Profile settings
                ProfileSettingsPane(
                    store: store,
                    bot: bot,
                    account: account,
                    client: profileClient,
                    titleZh: "记忆字符上限与上下文压缩参数",
                    titleEn: "Memory Limits & Context Compression",
                    sectionIds: ["memory"]
                )
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func memoryProviderFieldRow(_ field: MemoryProviderField, l: L10n) -> some View {
        let binding = Binding<String>(
            get: { providerFieldDrafts[field.key] ?? field.value },
            set: { providerFieldDrafts[field.key] = $0 }
        )
        VStack(alignment: .leading, spacing: 3) {
            switch field.kind {
            case .bool:
                Toggle(field.label, isOn: Binding(
                    get: {
                        let v = (providerFieldDrafts[field.key] ?? field.value).lowercased()
                        return v == "true" || v == "1"
                    },
                    set: { providerFieldDrafts[field.key] = $0 ? "true" : "false" }
                ))
                .font(.system(size: 12))
            case .select:
                HStack {
                    Text(field.label).font(.system(size: 12)).frame(width: 200, alignment: .leading)
                    Picker("", selection: binding) {
                        ForEach(field.options) { opt in
                            Text(opt.label).tag(opt.value)
                        }
                    }
                    .labelsHidden()
                    .controlSize(.small)
                }
            case .secret:
                HStack {
                    Text(field.label).font(.system(size: 12)).frame(width: 200, alignment: .leading)
                    SecureField(field.isSet ? l.t("已设置（留空不变）", "Configured (leave empty)") : (field.placeholder ?? ""), text: binding)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                }
            case .json:
                Text(field.label).font(.system(size: 12))
                TextEditor(text: binding)
                    .font(.system(size: 11, design: .monospaced))
                    .frame(height: 60)
                    .overlay(RoundedRectangle(cornerRadius: 5).stroke(Color.primary.opacity(0.12)))
            case .number, .text:
                HStack {
                    Text(field.label).font(.system(size: 12)).frame(width: 200, alignment: .leading)
                    TextField(field.placeholder ?? "", text: binding)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                }
            }
            if let desc = field.description, !desc.isEmpty {
                Text(desc)
                    .font(.system(size: 10.5))
                    .foregroundStyle(Color.secondary)
            }
        }
    }

    @ViewBuilder
    private func learningNodeSheet(node: LearningNodeContent, l: L10n) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("\(l.t("编辑学习节点", "Edit Learning Node")): \(node.label ?? node.id)")
                .font(.system(size: 14, weight: .semibold))
            TextEditor(text: $nodeDraftContent)
                .font(.system(size: 12, design: .monospaced))
                .frame(minHeight: 300)
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
            HStack {
                Spacer()
                Button(l.t("取消", "Cancel")) { editingNode = nil }
                Button(l.t("保存", "Save")) {
                    Task { await saveLearningNode(node.id) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(saving)
            }
        }
        .padding(16)
        .frame(width: 620, height: 420)
    }

    // MARK: - Actions

    private func loadAll(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: MemoryOverview, needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .memory,
            loginVersion: loginVersion
        ) {
            overview = cached.value
            memoryDraft = cached.value.memoryContent
            userDraft = cached.value.userContent
            if !cached.needsRevalidate && soul != nil { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .memory, loginVersion: loginVersion)
        do {
            let ov = try await client.getMemoryOverview(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(ov, fence: fence) {
                overview = ov
                memoryDraft = ov.memoryContent
                userDraft = ov.userContent
            }
            let soulView = try await client.getProfileSoul(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            soul = soulView
            soulDraft = soulView.content
            descDraft = soulView.description
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func saveSoul() async {
        saving = true
        errorMessage = nil
        statusMessage = nil
        do {
            try await client.saveProfileSoul(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, content: soulDraft, description: descDraft, proxy: account.proxy)
            statusMessage = store.l10n.t("人格与描述已保存", "Persona & description saved")
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func runAutoDescribe() async {
        saving = true
        errorMessage = nil
        do {
            let res = try await client.describeProfileAuto(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, overwrite: true, proxy: account.proxy)
            if !res.description.isEmpty { descDraft = res.description }
            statusMessage = res.ok ? store.l10n.t("已自动生成 Profile 描述", "Profile description generated") : (res.reason ?? store.l10n.t("生成未完成", "Describe incomplete"))
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func performRenameProfile() async {
        saving = true
        errorMessage = nil
        do {
            let updated = try await client.renameProfile(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, newName: renameDraft.trimmingCharacters(in: .whitespacesAndNewlines), proxy: account.proxy)
            renameDraft = ""
            statusMessage = store.l10n.t("Profile 已重命名为 \(updated)", "Profile renamed to \(updated)")
            try? await store.syncDashboardProfiles(accountId: account.id)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func performExportProfile() async {
        saving = true
        errorMessage = nil
        do {
            let res = try await client.exportProfile(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, output: exportOutputPath.isEmpty ? nil : exportOutputPath, proxy: account.proxy)
            statusMessage = store.l10n.t("Profile 已导出至：\(res.archive)", "Exported profile to: \(res.archive)")
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func performImportProfile() async {
        saving = true
        errorMessage = nil
        do {
            let res = try await client.importProfile(accountId: account.id, baseURL: account.baseURL, archive: importArchivePath, name: importTargetName.isEmpty ? nil : importTargetName, proxy: account.proxy)
            importArchivePath = ""
            importTargetName = ""
            statusMessage = store.l10n.t("已导入 Profile：\(res.name)", "Imported profile: \(res.name)")
            try? await store.syncDashboardProfiles(accountId: account.id)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func saveMemory(_ target: MemoryFileTarget) async {
        saving = true
        errorMessage = nil
        statusMessage = nil
        let expected = target == .memory ? overview?.memoryContent : overview?.userContent
        let content = target == .memory ? memoryDraft : userDraft
        do {
            try await client.saveMemoryFile(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, target: target, content: content, expectedContent: expected, proxy: account.proxy)
            statusMessage = store.l10n.t("\(target == .memory ? "MEMORY.md" : "USER.md") 已保存", "\(target == .memory ? "MEMORY.md" : "USER.md") saved")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func performReset(_ target: MemoryResetTarget) async {
        confirmResetTarget = nil
        saving = true
        errorMessage = nil
        do {
            try await client.resetMemory(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, target: target, proxy: account.proxy)
            statusMessage = store.l10n.t("记忆已重置 (\(target.rawValue))", "Memory reset (\(target.rawValue))")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func openLearningNode(_ id: String) async {
        errorMessage = nil
        do {
            let node = try await client.getLearningNode(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, id: id, proxy: account.proxy)
            nodeDraftContent = node.content
            editingNode = node
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveLearningNode(_ id: String) async {
        saving = true
        errorMessage = nil
        do {
            try await client.saveLearningNode(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, id: id, content: nodeDraftContent, proxy: account.proxy)
            editingNode = nil
            statusMessage = store.l10n.t("学习节点已保存", "Learning node saved")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func removeLearningNode(_ id: String) async {
        errorMessage = nil
        do {
            try await client.deleteLearningNode(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, id: id, proxy: account.proxy)
            statusMessage = store.l10n.t("学习节点已删除", "Learning node deleted")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func switchProvider(_ provider: String) async {
        saving = true
        errorMessage = nil
        do {
            let active = try await client.setMemoryProvider(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, provider: provider, proxy: account.proxy)
            statusMessage = store.l10n.t("已切换记忆供应商为 \(active)", "Switched memory provider to \(active)")
            await loadAll(force: true)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func loadProviderConfig(_ provider: String) async {
        inspectingProvider = provider
        setupResult = nil
        errorMessage = nil
        do {
            let cfg = try await client.getMemoryProviderConfig(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, provider: provider, surface: "declared", proxy: account.proxy)
            providerConfig = cfg
            var drafts: [String: String] = [:]
            for f in cfg.fields {
                drafts[f.key] = f.value
            }
            providerFieldDrafts = drafts
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveProviderConfig(_ cfg: MemoryProviderConfigView) async {
        saving = true
        errorMessage = nil
        do {
            let res = try await client.saveMemoryProviderConfig(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, provider: cfg.name, values: providerFieldDrafts, fields: cfg.fields, surface: "declared", proxy: account.proxy)
            statusMessage = res.message ?? store.l10n.t("记忆供应商配置已保存", "Memory provider config saved")
            await loadProviderConfig(cfg.name)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func runProviderSetup(_ cfg: MemoryProviderConfigView) async {
        saving = true
        errorMessage = nil
        do {
            setupResult = try await client.setupMemoryProvider(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, provider: cfg.name, values: providerFieldDrafts, fields: cfg.fields, proxy: account.proxy)
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }
}

private struct IdentifiableLearningNode: Identifiable {
    let node: LearningNodeContent
    var id: String { node.id }
}

// MARK: - 6C.2 Approvals, Security & File Checkpoints Pane

struct ApprovalsAndCheckpointsPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardMemoryApprovalsWorkspaceGatewayProtocol
    let profileClient: any DashboardSkillsToolsMCPGatewayProtocol

    @State private var checkpoints: CheckpointsOverview?
    @State private var loading = false
    @State private var pruning = false
    @State private var pruneStatusText: String?
    @State private var errorMessage: String?

    var body: some View {
        let l = store.l10n
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                ProfileSettingsPane(
                    store: store,
                    bot: bot,
                    account: account,
                    client: profileClient,
                    titleZh: "审批策略、命令白名单与安全脱敏",
                    titleEn: "Approval Policy, Command Allowlist & Security",
                    sectionIds: ["security"]
                )

                GroupBox(l.t("文件检查点存储与清理", "File Checkpoints & Pruning")) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            if let cp = checkpoints {
                                Text(l.t("共 \(cp.sessions.count) 个会话 · 总占用 \(formatBytes(cp.totalBytes))",
                                         "\(cp.sessions.count) sessions · Total \(formatBytes(cp.totalBytes))"))
                                    .font(.system(size: 12, weight: .medium))
                            } else {
                                Text(l.t("文件检查点", "File Checkpoints"))
                                    .font(.system(size: 12, weight: .medium))
                            }
                            Spacer()
                            Button(l.t("刷新检查点", "Refresh")) {
                                Task { await loadCheckpoints(force: true) }
                            }
                            .controlSize(.small)
                            .disabled(loading)

                            Button(l.t("立即清理过期检查点", "Prune Checkpoints")) {
                                Task { await runPrune() }
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(pruning)
                        }

                        if let errorMessage {
                            Text(errorMessage)
                                .font(.system(size: 11.5))
                                .foregroundStyle(Color.red)
                        }
                        if let pruneStatusText {
                            Text(pruneStatusText)
                                .font(.system(size: 11.5))
                                .foregroundStyle(Color.secondary)
                        }

                        if let cp = checkpoints, !cp.sessions.isEmpty {
                            ForEach(cp.sessions.prefix(30)) { row in
                                HStack {
                                    Text(row.session)
                                        .font(.system(size: 11.5, design: .monospaced))
                                    Spacer()
                                    Text("\(row.files) \(l.t("文件", "files")) · \(formatBytes(row.bytes))")
                                        .font(.system(size: 11))
                                        .foregroundStyle(Color.secondary)
                                }
                                Divider()
                            }
                        } else if !loading {
                            Text(l.t("当前没有文件检查点快照。", "No file checkpoints stored."))
                                .font(.system(size: 12))
                                .foregroundStyle(Color.secondary)
                        }
                    }
                    .padding(8)
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
            }
        }
        .task { await loadCheckpoints(force: false) }
    }

    private func formatBytes(_ bytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(max(0, bytes)), countStyle: .file)
    }

    private func loadCheckpoints(force: Bool) async {
        let loginVersion = store.currentLoginVersion(for: account.id)
        if !force, let cached: (value: CheckpointsOverview, needsRevalidate: Bool) = store.gatewaySettingsCache.read(
            accountId: account.id,
            section: .approvals,
            loginVersion: loginVersion
        ) {
            checkpoints = cached.value
            if !cached.needsRevalidate { return }
        }
        loading = true
        errorMessage = nil
        let fence = store.gatewaySettingsCache.beginRead(accountId: account.id, section: .approvals, loginVersion: loginVersion)
        do {
            let ov = try await client.listCheckpoints(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if store.gatewaySettingsCache.commitRead(ov, fence: fence) {
                checkpoints = ov
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func runPrune() async {
        pruning = true
        errorMessage = nil
        pruneStatusText = store.l10n.t("正在启动检查点清理…", "Starting checkpoint prune…")
        do {
            let pid = try await client.pruneCheckpoints(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, proxy: account.proxy)
            if let pid, pid > 0 {
                for _ in 0..<30 {
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                    let st = try await client.checkpointPruneStatus(accountId: account.id, baseURL: account.baseURL, pid: pid, proxy: account.proxy)
                    if st.state == .complete {
                        pruneStatusText = store.l10n.t("检查点清理完成。", "Checkpoint prune complete.")
                        break
                    } else if st.state == .failed {
                        pruneStatusText = store.l10n.t("检查点清理失败 (exit \(st.exitCode ?? -1))", "Prune failed (exit \(st.exitCode ?? -1))")
                        break
                    } else if st.state == .unknown {
                        pruneStatusText = store.l10n.t("检查点清理任务已结束。", "Checkpoint prune finished.")
                        break
                    }
                }
            } else {
                pruneStatusText = store.l10n.t("已触发检查点清理。", "Checkpoint prune triggered.")
            }
            await loadCheckpoints(force: true)
        } catch {
            errorMessage = error.localizedDescription
            pruneStatusText = nil
        }
        pruning = false
    }
}

// MARK: - 6C.3 Managed & Workspace Files Browser Pane

struct WorkspaceFilesBrowserPane: View {
    @Bindable var store: WorkspaceStore
    let bot: BotProfile
    let account: AccountRecord
    let client: any DashboardMemoryApprovalsWorkspaceGatewayProtocol

    @State private var mode: WorkspaceFileMode = .workspace
    @State private var listing: WorkspaceListing?
    @State private var currentPath: String = ""
    @State private var openedFile: WorkspaceTextFile?
    @State private var editorDraft: String = ""
    @State private var loading = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var statusMessage: String?

    @State private var showMkdirPrompt = false
    @State private var mkdirName = ""
    @State private var renameTarget: WorkspaceFileEntry?
    @State private var renameDraft = ""

    var body: some View {
        let l = store.l10n
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Picker("", selection: $mode) {
                    Text(l.t("工作区文件", "Workspace")).tag(WorkspaceFileMode.workspace)
                    Text(l.t("网关托管文件", "Managed")).tag(WorkspaceFileMode.managed)
                }
                .pickerStyle(.segmented)
                .frame(width: 210)

                if let parent = listing?.parent {
                    Button {
                        Task { await loadDir(path: parent) }
                    } label: {
                        Image(systemName: "arrow.up")
                    }
                    .controlSize(.small)
                    .help(l.t("返回上级目录", "Parent Directory"))
                }

                Text(listing?.path.isEmpty == false ? (listing?.path ?? "") : ".")
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(Color.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Spacer()

                Button {
                    mkdirName = ""
                    showMkdirPrompt = true
                } label: {
                    Label(l.t("新建目录", "New Folder"), systemImage: "folder.badge.plus")
                }
                .controlSize(.small)

                Button {
                    Task { await loadDir(path: currentPath) }
                } label: {
                    Label(l.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                }
                .controlSize(.small)
                .disabled(loading)
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)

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

            HSplitView {
                // Directory entries
                List {
                    if let entries = listing?.entries {
                        ForEach(entries) { entry in
                            HStack(spacing: 6) {
                                Image(systemName: entry.isDirectory ? "folder.fill" : "doc.text")
                                    .foregroundStyle(entry.isDirectory ? Color.accentColor : Color.secondary)
                                    .font(.system(size: 12))
                                Text(entry.name)
                                    .font(.system(size: 12))
                                    .lineLimit(1)
                                Spacer()
                                if let size = entry.size, !entry.isDirectory {
                                    Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                                        .font(.system(size: 10))
                                        .foregroundStyle(Color.secondary)
                                }
                            }
                            .contentShape(Rectangle())
                            .onTapGesture {
                                if entry.isDirectory {
                                    Task { await loadDir(path: entry.path) }
                                } else {
                                    Task { await openFile(entry.path) }
                                }
                            }
                            .contextMenu {
                                if !entry.isDirectory {
                                    Button(l.t("下载到本地…", "Download…")) {
                                        Task { await downloadFile(entry.path) }
                                    }
                                }
                                if mode == .workspace {
                                    Button(l.t("重命名…", "Rename…")) {
                                        renameTarget = entry
                                        renameDraft = entry.name
                                    }
                                }
                                Button(l.t("删除", "Delete"), role: .destructive) {
                                    Task { await deleteEntry(entry) }
                                }
                            }
                        }
                    }
                }
                .frame(minWidth: 230, idealWidth: 260, maxWidth: 320)

                // File viewer / CAS editor
                VStack(alignment: .leading, spacing: 8) {
                    if let file = openedFile {
                        HStack(spacing: 8) {
                            Text(file.path)
                                .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            if file.binary {
                                Text(l.t("二进制文件", "Binary")).font(.system(size: 10.5)).foregroundStyle(Color.orange)
                            } else if file.truncated {
                                Text(l.t("已截断（只读）", "Truncated (Read-Only)")).font(.system(size: 10.5)).foregroundStyle(Color.orange)
                            }
                            Button {
                                Task { await downloadFile(file.path) }
                            } label: {
                                Label(l.t("下载", "Download"), systemImage: "arrow.down.circle")
                            }
                            .controlSize(.small)

                            if !file.binary && !file.truncated {
                                Button(l.t("保存 (CAS)", "Save")) {
                                    Task { await saveOpenedFile(file) }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(saving || editorDraft == file.text)
                            }
                        }

                        if file.binary {
                            VStack(spacing: 10) {
                                Spacer()
                                Image(systemName: "doc.zipper")
                                    .font(.system(size: 28))
                                    .foregroundStyle(Color.secondary)
                                Text(l.t("该文件为二进制格式，请点击右上角“下载”保存到本地查看。", "This is a binary file. Click Download to save it locally."))
                                    .font(.system(size: 12))
                                    .foregroundStyle(Color.secondary)
                                Spacer()
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            TextEditor(text: $editorDraft)
                                .font(.system(size: 12, design: .monospaced))
                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.primary.opacity(0.12)))
                        }
                    } else {
                        VStack(spacing: 10) {
                            Spacer()
                            Image(systemName: "doc.text.magnifyingglass")
                                .font(.system(size: 26))
                                .foregroundStyle(Color.secondary)
                            Text(l.t("选择左侧文件以预览、编辑或下载（右键可重命名/删除）。", "Select a file on the left to view, edit, or download."))
                                .font(.system(size: 12))
                                .foregroundStyle(Color.secondary)
                            Spacer()
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task { await loadDir(path: "") }
        .onChange(of: mode) { _, _ in
            openedFile = nil
            currentPath = ""
            Task { await loadDir(path: "") }
        }
        .sheet(isPresented: $showMkdirPrompt) {
            VStack(alignment: .leading, spacing: 12) {
                Text(l.t("新建目录", "New Folder")).font(.system(size: 14, weight: .semibold))
                TextField(l.t("目录名（如 reports）", "Folder name"), text: $mkdirName)
                    .textFieldStyle(.roundedBorder)
                HStack {
                    Spacer()
                    Button(l.t("取消", "Cancel")) { showMkdirPrompt = false }
                    Button(l.t("创建", "Create")) {
                        Task { await createDir() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(mkdirName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(16)
            .frame(width: 360)
        }
        .sheet(item: $renameTarget) { entry in
            VStack(alignment: .leading, spacing: 12) {
                Text("\(l.t("重命名", "Rename")): \(entry.name)").font(.system(size: 14, weight: .semibold))
                TextField(l.t("新文件名", "New filename"), text: $renameDraft)
                    .textFieldStyle(.roundedBorder)
                HStack {
                    Spacer()
                    Button(l.t("取消", "Cancel")) { renameTarget = nil }
                    Button(l.t("确认", "Confirm")) {
                        Task { await confirmRename(entry) }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(renameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(16)
            .frame(width: 360)
        }
    }

    private func loadDir(path: String) async {
        loading = true
        errorMessage = nil
        do {
            let list = try await client.listWorkspaceFiles(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, path: path.isEmpty ? nil : path, mode: mode, proxy: account.proxy)
            listing = list
            currentPath = list.path
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func openFile(_ path: String) async {
        errorMessage = nil
        statusMessage = nil
        do {
            let file = try await client.readWorkspaceFile(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, path: path, mode: mode, sessionId: nil, proxy: account.proxy)
            openedFile = file
            editorDraft = file.text
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func saveOpenedFile(_ file: WorkspaceTextFile) async {
        saving = true
        errorMessage = nil
        statusMessage = nil
        do {
            let verified = try await client.writeWorkspaceFile(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, path: file.path, content: editorDraft, mode: mode, expected: file, sessionId: nil, proxy: account.proxy)
            if let verified {
                openedFile = verified
                editorDraft = verified.text
            }
            statusMessage = store.l10n.t("文件已安全保存并回读确认", "File saved and verified")
        } catch {
            errorMessage = error.localizedDescription
        }
        saving = false
    }

    private func createDir() async {
        let name = mkdirName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        let base = currentPath.trimmingCharacters(in: .whitespacesAndNewlines)
        let fullPath: String
        if base.isEmpty || base == "." {
            fullPath = name
        } else if base == "/" {
            fullPath = "/\(name)"
        } else {
            fullPath = "\(base)/\(name)"
        }
        errorMessage = nil
        do {
            _ = try await client.createWorkspaceDir(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, path: fullPath, mode: mode, proxy: account.proxy)
            showMkdirPrompt = false
            statusMessage = store.l10n.t("目录已创建", "Folder created")
            await loadDir(path: currentPath)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func confirmRename(_ entry: WorkspaceFileEntry) async {
        errorMessage = nil
        do {
            _ = try await client.renameWorkspacePath(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, path: entry.path, newName: renameDraft, mode: mode, proxy: account.proxy)
            renameTarget = nil
            statusMessage = store.l10n.t("重命名成功", "Renamed successfully")
            await loadDir(path: currentPath)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func deleteEntry(_ entry: WorkspaceFileEntry) async {
        errorMessage = nil
        do {
            _ = try await client.deleteWorkspaceFile(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, path: entry.path, mode: mode, recursive: entry.isDirectory, proxy: account.proxy)
            if openedFile?.path == entry.path { openedFile = nil }
            statusMessage = store.l10n.t("已删除 \(entry.name)", "Deleted \(entry.name)")
            await loadDir(path: currentPath)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func downloadFile(_ path: String) async {
        errorMessage = nil
        statusMessage = nil
        let expectedLoginVersion = store.currentLoginVersion(for: account.id)
        do {
            let download = try await client.downloadWorkspaceBinary(accountId: account.id, baseURL: account.baseURL, profile: bot.profileName, path: path, mode: mode, sessionId: nil, proxy: account.proxy)
            guard store.currentLoginVersion(for: account.id) == expectedLoginVersion else {
                throw HermesError(message: store.l10n.t("Hermes 连接已更改，已取消保存", "Hermes connection changed; save cancelled"), statusCode: 409)
            }
            let panel = NSSavePanel()
            panel.nameFieldStringValue = download.filename
            panel.canCreateDirectories = true
            let response = await panel.begin()
            guard response == .OK, let url = panel.url else { return }
            try WorkspaceFileAtomicWriter.writeAtomically(data: download.data, to: url)
            statusMessage = store.l10n.t("已原子保存至 \(url.lastPathComponent)", "Saved atomically to \(url.lastPathComponent)")
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
