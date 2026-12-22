import Charts
import HermesCore
import SwiftUI
import WebKit

// MARK: - Streaming Unclosed IUI Placeholder (Prevents Flicker)

public struct IUIStreamingPlaceholderView: View {
    let kind: String
    let l10n: L10n

    public init(kind: String, l10n: L10n = L10n(language: .system)) {
        self.kind = kind
        self.l10n = l10n
    }

    public var body: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(kind == "iui-html"
                 ? l10n.t("正在生成沙箱交互视图…", "Generating sandboxed interactive view…")
                 : l10n.t("正在构建 Intelligent UI 组件…", "Building Intelligent UI component…"))
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
            Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(Color.accentColor.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.accentColor.opacity(0.18), lineWidth: 1)
        )
    }
}

// MARK: - Track 1: Sandboxed WKWebView (`hermes-iui://sandbox/frame`)

public struct IUIWebSandboxContainerView: View {
    let htmlFragment: String
    let onSendPrompt: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @State private var measuredHeight: CGFloat = 220

    public var body: some View {
        IUIWebSandboxRepresentable(
            htmlFragment: htmlFragment,
            isDark: colorScheme == .dark,
            onResize: { newHeight in
                let clamped = max(80, min(900, CGFloat(newHeight)))
                if abs(measuredHeight - clamped) > 2 {
                    measuredHeight = clamped
                }
            },
            onSendPrompt: onSendPrompt
        )
        .frame(height: measuredHeight)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.primary.opacity(0.12), lineWidth: 1)
        )
    }
}

private final class IUISandboxSchemeHandler: NSObject, WKURLSchemeHandler {
    private let shellData = Data(IUISandboxPolicy.buildSandboxShellHTML().utf8)

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url,
              IUISandboxPolicy.isAllowedFrameURL(url.absoluteString) else {
            let notFound = HTTPURLResponse(url: urlSchemeTask.request.url ?? URL(string: IUISandboxPolicy.sandboxURL)!, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            urlSchemeTask.didReceive(notFound)
            urlSchemeTask.didFinish()
            return
        }
        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Content-Type": "text/html; charset=utf-8",
                "Content-Security-Policy": IUISandboxPolicy.csp,
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store"
            ]
        )!
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(shellData)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {}
}

private struct IUIWebSandboxRepresentable: NSViewRepresentable {
    let htmlFragment: String
    let isDark: Bool
    let onResize: (Double) -> Void
    let onSendPrompt: ((String) -> Void)?

    func makeCoordinator() -> Coordinator {
        Coordinator(onResize: onResize, onSendPrompt: onSendPrompt)
    }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(IUISandboxSchemeHandler(), forURLScheme: IUISandboxPolicy.scheme)
        config.userContentController.add(context.coordinator, name: IUISandboxPolicy.messageHandlerName)
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.setValue(false, forKey: "drawsBackground")
        context.coordinator.webView = webView
        context.coordinator.pendingFragment = htmlFragment
        context.coordinator.pendingDark = isDark
        if let url = URL(string: IUISandboxPolicy.sandboxURL) {
            webView.load(URLRequest(url: url))
        }
        return webView
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {
        context.coordinator.onResize = onResize
        context.coordinator.onSendPrompt = onSendPrompt
        let fragmentChanged = context.coordinator.lastRenderedFragment != htmlFragment
        let themeChanged = context.coordinator.lastRenderedDark != isDark
        context.coordinator.pendingFragment = htmlFragment
        context.coordinator.pendingDark = isDark
        if context.coordinator.isReady {
            if fragmentChanged {
                context.coordinator.pushPayload()
            } else if themeChanged {
                context.coordinator.pushTheme()
            }
        }
    }

    static func dismantleNSView(_ nsView: WKWebView, coordinator: Coordinator) {
        nsView.configuration.userContentController.removeScriptMessageHandler(forName: IUISandboxPolicy.messageHandlerName)
        nsView.navigationDelegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        weak var webView: WKWebView?
        var onResize: (Double) -> Void
        var onSendPrompt: ((String) -> Void)?
        var isReady = false
        var pendingFragment = ""
        var pendingDark = false
        var lastRenderedFragment = ""
        var lastRenderedDark = false

        init(onResize: @escaping (Double) -> Void, onSendPrompt: ((String) -> Void)?) {
            self.onResize = onResize
            self.onSendPrompt = onSendPrompt
        }

        // Strict navigation guard: allow ONLY `hermes-iui://sandbox/frame`
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if IUISandboxPolicy.isAllowedNavigationURL(navigationAction.request.url) {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == IUISandboxPolicy.messageHandlerName,
                  let dict = message.body as? [String: Any],
                  let type = dict["type"] as? String else { return }
            switch type {
            case "ready":
                isReady = true
                pushPayload()
            case "resize":
                if let h = dict["height"] as? Double { onResize(h) }
                else if let n = dict["height"] as? NSNumber { onResize(n.doubleValue) }
            case "prompt":
                if let text = dict["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    onSendPrompt?(String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(2000)))
                }
            default:
                break
            }
        }

        func pushPayload() {
            guard let webView else { return }
            let sanitized = IUISandboxPolicy.sanitizeHTMLFragment(pendingFragment)
            let payload: [String: Any] = [
                "dark": pendingDark,
                "tokens": IUISandboxPolicy.themeTokens(isDark: pendingDark),
                "headStyles": sanitized.styles,
                "bodyHtml": sanitized.body
            ]
            guard let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else { return }
            lastRenderedFragment = pendingFragment
            lastRenderedDark = pendingDark
            webView.evaluateJavaScript("window.__hermesRenderPayload && window.__hermesRenderPayload(\(json));")
        }

        func pushTheme() {
            guard let webView else { return }
            let tokens = IUISandboxPolicy.themeTokens(isDark: pendingDark)
            guard let data = try? JSONSerialization.data(withJSONObject: tokens),
                  let json = String(data: data, encoding: .utf8) else { return }
            lastRenderedDark = pendingDark
            webView.evaluateJavaScript("window.__hermesApplyTheme && window.__hermesApplyTheme(\(pendingDark ? "true" : "false"), \(json));")
        }
    }
}

// MARK: - Track 2: Native SwiftUI + Swift Charts Widgets (`iui`)

public struct IUINativeBlockView: View {
    let source: String
    let onSendPrompt: ((String) -> Void)?

    @State private var stateOverrides: [String: IUIValue] = [:]
    @State private var localTabs: [String: String] = [:]
    @State private var localStepIndex: [String: Int] = [:]
    @State private var tableSearch: [String: String] = [:]
    @State private var tableSortKey: [String: String] = [:]
    @State private var tableSortAsc: [String: Bool] = [:]

    private var document: IUIDocument { IUIParser.parse(source) }

    public var body: some View {
        let doc = document
        let l = L10n(language: .system)
        if !doc.securityViolations.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Label(l.t("已拦截不安全的 Intelligent UI 表达式", "Blocked unsafe Intelligent UI expression"), systemImage: "shield.slash.fill")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(.red)
                ForEach(doc.securityViolations, id: \.self) { v in
                    Text(v).font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
            }
            .padding(12)
            .background(Color.red.opacity(0.08))
            .clipShape(RoundedRectangle(cornerRadius: 10))
        } else {
            let scope = IUIActionInterpreter.computeScope(document: doc, overrides: stateOverrides)
            VStack(alignment: .leading, spacing: 10) {
                ForEach(doc.nodes) { node in
                    renderNode(node, doc: doc, scope: scope)
                }
            }
        }
    }

    private func evalProp(_ prop: IUIPropValue?, scope: [String: IUIValue]) -> IUIValue {
        guard let prop else { return .null }
        switch prop {
        case .literal(let val): return val
        case .expression(let expr):
            return (try? IUIExpressionEvaluator.evaluate(expr, scope: scope)) ?? .null
        }
    }

    private func propString(_ props: [String: IUIPropValue], _ key: String, scope: [String: IUIValue]) -> String {
        evalProp(props[key], scope: scope).stringValue
    }

    private func propDouble(_ props: [String: IUIPropValue], _ key: String, scope: [String: IUIValue], default def: Double) -> Double {
        evalProp(props[key], scope: scope).doubleValue ?? def
    }

    private func propBool(_ props: [String: IUIPropValue], _ key: String, scope: [String: IUIValue], default def: Bool = false) -> Bool {
        guard props[key] != nil else { return def }
        return evalProp(props[key], scope: scope).boolValue
    }

    private func runHandler(_ prop: IUIPropValue?, arg: IUIValue? = nil, doc: IUIDocument, scope: [String: IUIValue]) {
        guard case .expression(let expr) = prop else { return }
        switch IUIActionInterpreter.evaluateHandler(expression: expr, argValue: arg, document: doc, scope: scope) {
        case .setState(let name, let val):
            stateOverrides[name] = val
        case .sendPrompt(let text):
            onSendPrompt?(text)
        case .none:
            break
        }
    }

    private func toneColor(_ tone: IUITone) -> Color {
        switch tone {
        case .accent: return .accentColor
        case .positive: return .green
        case .warning: return .orange
        case .danger: return .red
        case .neutral: return .secondary
        }
    }

    private func renderNode(_ node: IUINode, doc: IUIDocument, scope: [String: IUIValue]) -> AnyView {
        switch node {
        case .text(_, let val):
            return AnyView(Text(val).font(.system(size: 13)).textSelection(.enabled))
        case .expr(_, let expr):
            let val = (try? IUIExpressionEvaluator.evaluate(expr, scope: scope)) ?? .null
            return AnyView(Text(val.stringValue).font(.system(size: 13)).textSelection(.enabled))
        case .element(let id, let tag, let props, let children):
            return AnyView(renderElement(id: id, tag: tag, props: props, children: children, doc: doc, scope: scope))
        }
    }

    @ViewBuilder
    private func renderElement(id: String, tag: String, props: [String: IUIPropValue], children: [IUINode], doc: IUIDocument, scope: [String: IUIValue]) -> some View {
        switch tag {
        case "Card":
            let title = propString(props, "title", scope: scope)
            let subtitle = propString(props, "subtitle", scope: scope)
            let badge = propString(props, "badge", scope: scope)
            let tone = IUITone.normalize(propString(props, "tone", scope: scope))
            VStack(alignment: .leading, spacing: 10) {
                if !title.isEmpty || !badge.isEmpty {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            if !title.isEmpty {
                                Text(title).font(.system(size: 14, weight: .semibold))
                            }
                            if !subtitle.isEmpty {
                                Text(subtitle).font(.system(size: 11.5)).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        if !badge.isEmpty {
                            Text(badge)
                                .font(.system(size: 10.5, weight: .medium))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(toneColor(tone).opacity(0.15))
                                .foregroundStyle(toneColor(tone))
                                .clipShape(Capsule())
                        }
                    }
                }
                ForEach(children) { child in renderNode(child, doc: doc, scope: scope) }
            }
            .padding(14)
            .background(Color(nsColor: .controlBackgroundColor).opacity(0.7))
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.primary.opacity(0.1), lineWidth: 1))

        case "Section":
            let title = propString(props, "title", scope: scope)
            VStack(alignment: .leading, spacing: 8) {
                if !title.isEmpty {
                    Text(title).font(.system(size: 13, weight: .semibold)).foregroundStyle(.secondary)
                }
                ForEach(children) { child in renderNode(child, doc: doc, scope: scope) }
            }

        case "Stack":
            let dir = propString(props, "direction", scope: scope).lowercased()
            if dir == "horizontal" {
                HStack(spacing: 10) {
                    ForEach(children) { child in renderNode(child, doc: doc, scope: scope) }
                }
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(children) { child in renderNode(child, doc: doc, scope: scope) }
                }
            }

        case "Grid":
            let cols = max(1, min(4, Int(propDouble(props, "cols", scope: scope, default: 2))))
            let columns = Array(repeating: GridItem(.flexible(), spacing: 10), count: cols)
            LazyVGrid(columns: columns, alignment: .leading, spacing: 10) {
                ForEach(children) { child in renderNode(child, doc: doc, scope: scope) }
            }

        case "Tabs":
            let tabElements: [(value: String, label: String, children: [IUINode])] = children.compactMap { child in
                if case .element(_, let cTag, let cProps, let cChildren) = child, cTag == "Tab" {
                    let val = propString(cProps, "value", scope: scope)
                    let lbl = propString(cProps, "label", scope: scope)
                    return (val.isEmpty ? lbl : val, lbl.isEmpty ? val : lbl, cChildren)
                }
                return nil
            }
            let controlled = propString(props, "value", scope: scope)
            let defaultVal = propString(props, "defaultValue", scope: scope)
            let active = !controlled.isEmpty ? controlled : (localTabs[id] ?? (defaultVal.isEmpty ? (tabElements.first?.value ?? "") : defaultVal))
            VStack(alignment: .leading, spacing: 10) {
                Picker("", selection: Binding(
                    get: { active },
                    set: { next in
                        localTabs[id] = next
                        runHandler(props["onChange"], arg: .string(next), doc: doc, scope: scope)
                    }
                )) {
                    ForEach(tabElements, id: \.value) { tab in
                        Text(tab.label).tag(tab.value)
                    }
                }
                .pickerStyle(.segmented)
                if let currentTab = tabElements.first(where: { $0.value == active }) ?? tabElements.first {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(currentTab.children) { child in renderNode(child, doc: doc, scope: scope) }
                    }
                }
            }

        case "Divider":
            Divider()

        case "Heading":
            let level = Int(propDouble(props, "level", scope: scope, default: 2))
            let txt = collectChildText(children, scope: scope)
            Text(txt).font(.system(size: level == 1 ? 17 : (level == 2 ? 15 : 13.5), weight: .semibold))

        case "Text":
            let tone = IUITone.normalize(propString(props, "tone", scope: scope))
            let txt = collectChildText(children, scope: scope)
            Text(txt)
                .font(.system(size: 13))
                .foregroundStyle(tone == .neutral ? Color.primary : toneColor(tone))
                .textSelection(.enabled)

        case "Badge":
            let tone = IUITone.normalize(propString(props, "tone", scope: scope))
            Text(collectChildText(children, scope: scope))
                .font(.system(size: 11, weight: .medium))
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(toneColor(tone).opacity(0.15))
                .foregroundStyle(toneColor(tone))
                .clipShape(Capsule())

        case "Metric":
            let label = propString(props, "label", scope: scope)
            let value = propString(props, "value", scope: scope)
            let hint = propString(props, "hint", scope: scope)
            let delta = propString(props, "delta", scope: scope)
            let tone = IUITone.normalize(propString(props, "tone", scope: scope))
            VStack(alignment: .leading, spacing: 3) {
                Text(label).font(.system(size: 11)).foregroundStyle(.secondary)
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(value)
                        .font(.system(size: 19, weight: .bold, design: .rounded))
                        .foregroundStyle(tone == .neutral ? Color.primary : toneColor(tone))
                    if !delta.isEmpty {
                        Text(delta).font(.system(size: 11, weight: .medium)).foregroundStyle(toneColor(tone))
                    }
                }
                if !hint.isEmpty {
                    Text(hint).font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 8))

        case "KeyValue":
            if case .array(let items) = evalProp(props["items"], scope: scope) {
                VStack(spacing: 6) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        if case .object(let obj) = item {
                            let k = obj["label"]?.stringValue ?? ""
                            let v = obj["value"]?.stringValue ?? ""
                            let tone = IUITone.normalize(obj["tone"]?.stringValue)
                            HStack {
                                Text(k).font(.system(size: 12)).foregroundStyle(.secondary)
                                Spacer()
                                Text(v).font(.system(size: 12, weight: .medium)).foregroundStyle(tone == .neutral ? Color.primary : toneColor(tone))
                            }
                        }
                    }
                }
            }

        case "Callout":
            let title = propString(props, "title", scope: scope)
            let tone = IUITone.normalize(propString(props, "tone", scope: scope), fallback: .accent)
            let bodyText = collectChildText(children, scope: scope)
            VStack(alignment: .leading, spacing: 4) {
                if !title.isEmpty {
                    Text(title).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(toneColor(tone))
                }
                if !bodyText.isEmpty {
                    Text(bodyText).font(.system(size: 12.5)).textSelection(.enabled)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(toneColor(tone).opacity(0.1))
            .clipShape(RoundedRectangle(cornerRadius: 8))

        case "Progress":
            let label = propString(props, "label", scope: scope)
            let value = propDouble(props, "value", scope: scope, default: 0)
            let maxVal = max(0.0001, propDouble(props, "max", scope: scope, default: 100))
            let tone = IUITone.normalize(propString(props, "tone", scope: scope), fallback: .accent)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(label).font(.system(size: 12)).foregroundStyle(.secondary)
                    Spacer()
                    Text("\(Int((min(maxVal, max(0, value)) / maxVal) * 100))%")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                ProgressView(value: min(maxVal, max(0, value)), total: maxVal)
                    .tint(toneColor(tone))
            }

        case "Diff":
            let title = propString(props, "title", scope: scope)
            let before = propString(props, "before", scope: scope)
            let after = propString(props, "after", scope: scope)
            VStack(alignment: .leading, spacing: 6) {
                if !title.isEmpty {
                    Text(title).font(.system(size: 12, weight: .semibold)).foregroundStyle(.secondary)
                }
                HStack(alignment: .top, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Before").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(.red)
                        Text(before).font(.system(size: 12, design: .monospaced)).textSelection(.enabled)
                    }
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.red.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 8))

                    VStack(alignment: .leading, spacing: 2) {
                        Text("After").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(.green)
                        Text(after).font(.system(size: 12, design: .monospaced)).textSelection(.enabled)
                    }
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.green.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                }
            }

        case "Chart":
            renderChart(props: props, scope: scope)

        case "Table":
            renderTable(id: id, props: props, scope: scope)

        case "Steps":
            renderSteps(id: id, props: props, doc: doc, scope: scope)

        case "Timeline":
            if case .array(let items) = evalProp(props["items"], scope: scope) {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        if case .object(let obj) = item {
                            let tone = IUITone.normalize(obj["tone"]?.stringValue, fallback: .accent)
                            HStack(alignment: .top, spacing: 8) {
                                Circle().fill(toneColor(tone)).frame(width: 8, height: 8).padding(.top, 5)
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack {
                                        Text(obj["title"]?.stringValue ?? "").font(.system(size: 12.5, weight: .semibold))
                                        Spacer()
                                        Text(obj["time"]?.stringValue ?? "").font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                                    }
                                    if let detail = obj["detail"]?.stringValue, !detail.isEmpty {
                                        Text(detail).font(.system(size: 12)).foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                    }
                }
            }

        case "Slider":
            let label = propString(props, "label", scope: scope)
            let unit = propString(props, "unit", scope: scope)
            let minV = propDouble(props, "min", scope: scope, default: 0)
            let maxV = propDouble(props, "max", scope: scope, default: 100)
            let step = max(0.01, propDouble(props, "step", scope: scope, default: 1))
            let val = propDouble(props, "value", scope: scope, default: minV)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(label).font(.system(size: 12))
                    Spacer()
                    Text("\(IUIValue.number(val).stringValue)\(unit)")
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                }
                Slider(
                    value: Binding(
                        get: { min(maxV, max(minV, val)) },
                        set: { next in runHandler(props["onChange"], arg: .number(next), doc: doc, scope: scope) }
                    ),
                    in: minV...max(minV + step, maxV),
                    step: step
                )
            }

        case "Toggle":
            let label = propString(props, "label", scope: scope)
            let checked = propBool(props, "checked", scope: scope)
            Toggle(label, isOn: Binding(
                get: { checked },
                set: { next in runHandler(props["onChange"], arg: .bool(next), doc: doc, scope: scope) }
            ))
            .font(.system(size: 12.5))

        case "Segmented":
            let label = propString(props, "label", scope: scope)
            let currentVal = propString(props, "value", scope: scope)
            if case .array(let opts) = evalProp(props["options"], scope: scope) {
                let pairs: [(String, String)] = opts.compactMap { item in
                    if case .object(let o) = item {
                        let v = o["value"]?.stringValue ?? ""
                        let l = o["label"]?.stringValue ?? v
                        return (v, l)
                    }
                    return nil
                }
                Picker(label, selection: Binding(
                    get: { currentVal },
                    set: { next in runHandler(props["onChange"], arg: .string(next), doc: doc, scope: scope) }
                )) {
                    ForEach(pairs, id: \.0) { p in Text(p.1).tag(p.0) }
                }
                .pickerStyle(.segmented)
            }

        case "TextInput":
            let label = propString(props, "label", scope: scope)
            let placeholder = propString(props, "placeholder", scope: scope)
            let val = propString(props, "value", scope: scope)
            HStack {
                if !label.isEmpty { Text(label).font(.system(size: 12)) }
                TextField(placeholder, text: Binding(
                    get: { val },
                    set: { next in runHandler(props["onChange"], arg: .string(next), doc: doc, scope: scope) }
                ))
                .textFieldStyle(.roundedBorder)
            }

        case "NumberInput":
            let label = propString(props, "label", scope: scope)
            let val = propDouble(props, "value", scope: scope, default: 0)
            let step = max(0.1, propDouble(props, "step", scope: scope, default: 1))
            Stepper(value: Binding(
                get: { val },
                set: { next in runHandler(props["onChange"], arg: .number(next), doc: doc, scope: scope) }
            ), step: step) {
                Text("\(label): \(IUIValue.number(val).stringValue)").font(.system(size: 12.5))
            }

        case "Button":
            let label = collectChildText(children, scope: scope)
            let variant = propString(props, "variant", scope: scope)
            if variant == "primary" {
                Button(label) { runHandler(props["onClick"], doc: doc, scope: scope) }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
            } else {
                Button(label) { runHandler(props["onClick"], doc: doc, scope: scope) }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }

        case "ActionPrompt":
            let label = propString(props, "label", scope: scope)
            let prompt = propString(props, "prompt", scope: scope)
            Button {
                if !prompt.isEmpty { onSendPrompt?(prompt) }
            } label: {
                Label(label.isEmpty ? prompt : label, systemImage: "sparkles")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)

        default:
            VStack(alignment: .leading, spacing: 6) {
                ForEach(children) { child in renderNode(child, doc: doc, scope: scope) }
            }
        }
    }

    @ViewBuilder
    private func renderChart(props: [String: IUIPropValue], scope: [String: IUIValue]) -> some View {
        let chartType = propString(props, "type", scope: scope).lowercased()
        let title = propString(props, "title", scope: scope)
        let xKey = propString(props, "xKey", scope: scope)
        let yKey = propString(props, "yKey", scope: scope)
        let points: [(x: String, y: Double, series: String)] = {
            guard case .array(let rows) = evalProp(props["data"], scope: scope) else { return [] }
            if case .array(let seriesArr) = evalProp(props["series"], scope: scope), !seriesArr.isEmpty {
                var out: [(String, Double, String)] = []
                for s in seriesArr {
                    guard case .object(let sObj) = s,
                          let key = sObj["key"]?.stringValue, !key.isEmpty else { continue }
                    let label = sObj["label"]?.stringValue ?? key
                    for row in rows {
                        if case .object(let rObj) = row, let yVal = rObj[key]?.doubleValue {
                            out.append((rObj[xKey]?.stringValue ?? "", yVal, label))
                        }
                    }
                }
                return out
            }
            return rows.compactMap { row in
                guard case .object(let rObj) = row, let yVal = rObj[yKey]?.doubleValue else { return nil }
                return (rObj[xKey]?.stringValue ?? "", yVal, yKey.isEmpty ? "Value" : yKey)
            }
        }()

        VStack(alignment: .leading, spacing: 6) {
            if !title.isEmpty {
                Text(title).font(.system(size: 12.5, weight: .semibold))
            }
            Chart(Array(points.enumerated()), id: \.offset) { _, pt in
                switch chartType {
                case "bar":
                    BarMark(x: .value("X", pt.x), y: .value("Y", pt.y))
                        .foregroundStyle(by: .value("Series", pt.series))
                case "area":
                    AreaMark(x: .value("X", pt.x), y: .value("Y", pt.y))
                        .foregroundStyle(by: .value("Series", pt.series))
                default:
                    LineMark(x: .value("X", pt.x), y: .value("Y", pt.y))
                        .foregroundStyle(by: .value("Series", pt.series))
                    PointMark(x: .value("X", pt.x), y: .value("Y", pt.y))
                        .foregroundStyle(by: .value("Series", pt.series))
                }
            }
            .frame(height: 190)
        }
        .padding(10)
        .background(Color.primary.opacity(0.03))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private func renderTable(id: String, props: [String: IUIPropValue], scope: [String: IUIValue]) -> some View {
        let title = propString(props, "title", scope: scope)
        let searchable = propBool(props, "searchable", scope: scope)
        let sortable = propBool(props, "sortable", scope: scope)
        let cols: [(key: String, label: String)] = {
            guard case .array(let arr) = evalProp(props["columns"], scope: scope) else { return [] }
            return arr.compactMap { item in
                guard case .object(let o) = item, let k = o["key"]?.stringValue else { return nil }
                return (k, o["label"]?.stringValue ?? k)
            }
        }()
        let rawRows: [[String: IUIValue]] = {
            guard case .array(let arr) = evalProp(props["rows"], scope: scope) else { return [] }
            return arr.compactMap { item in
                if case .object(let o) = item { return o }
                return nil
            }
        }()
        let query = (tableSearch[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = query.isEmpty ? rawRows : rawRows.filter { row in
            cols.contains { (row[$0.key]?.stringValue.lowercased().contains(query) ?? false) }
        }
        let sortKey = tableSortKey[id]
        let asc = tableSortAsc[id] ?? true
        let sorted = sortKey.map { sk in
            filtered.sorted { a, b in
                let va = a[sk] ?? .null
                let vb = b[sk] ?? .null
                if let na = va.doubleValue, let nb = vb.doubleValue {
                    return asc ? na < nb : na > nb
                }
                return asc ? va.stringValue < vb.stringValue : va.stringValue > vb.stringValue
            }
        } ?? filtered

        VStack(alignment: .leading, spacing: 6) {
            HStack {
                if !title.isEmpty { Text(title).font(.system(size: 12.5, weight: .semibold)) }
                Spacer()
                if searchable {
                    TextField(L10n(language: .system).t("筛选…", "Filter…"), text: Binding(
                        get: { tableSearch[id] ?? "" },
                        set: { tableSearch[id] = $0 }
                    ))
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 150)
                }
            }
            ScrollView(.horizontal, showsIndicators: true) {
                Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                    GridRow {
                        ForEach(cols, id: \.key) { col in
                            Button {
                                guard sortable else { return }
                                if tableSortKey[id] == col.key {
                                    tableSortAsc[id] = !(tableSortAsc[id] ?? true)
                                } else {
                                    tableSortKey[id] = col.key
                                    tableSortAsc[id] = true
                                }
                            } label: {
                                HStack(spacing: 3) {
                                    Text(col.label).font(.system(size: 12, weight: .semibold))
                                    if sortable && tableSortKey[id] == col.key {
                                        Image(systemName: (tableSortAsc[id] ?? true) ? "chevron.up" : "chevron.down")
                                            .font(.system(size: 9))
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .background(Color.primary.opacity(0.06))

                    ForEach(Array(sorted.enumerated()), id: \.offset) { _, row in
                        Divider()
                        GridRow {
                            ForEach(cols, id: \.key) { col in
                                Text(row[col.key]?.stringValue ?? "")
                                    .font(.system(size: 12))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                            }
                        }
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.1), lineWidth: 1))
            }
        }
    }

    @ViewBuilder
    private func renderSteps(id: String, props: [String: IUIPropValue], doc: IUIDocument, scope: [String: IUIValue]) -> some View {
        let items: [(title: String, detail: String)] = {
            guard case .array(let arr) = evalProp(props["items"], scope: scope) else { return [] }
            return arr.compactMap { item in
                guard case .object(let o) = item else { return nil }
                return (o["title"]?.stringValue ?? "", o["detail"]?.stringValue ?? "")
            }
        }()
        let activeIdx: Int = {
            if props["active"] != nil {
                return max(0, min(max(0, items.count - 1), Int(propDouble(props, "active", scope: scope, default: 0))))
            }
            return max(0, min(max(0, items.count - 1), localStepIndex[id] ?? 0))
        }()

        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Step \(activeIdx + 1) / \(items.count)")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Color.accentColor)
                    Text(items[activeIdx].title).font(.system(size: 13, weight: .semibold))
                    Spacer()
                }
                Text(items[activeIdx].detail)
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                let l = L10n(language: .system)
                HStack {
                    Button(l.t("上一步", "Previous")) {
                        let prev = max(0, activeIdx - 1)
                        localStepIndex[id] = prev
                        runHandler(props["onChange"], arg: .number(Double(prev)), doc: doc, scope: scope)
                    }
                    .controlSize(.small)
                    .disabled(activeIdx <= 0)
                    Button(l.t("下一步", "Next")) {
                        let next = min(items.count - 1, activeIdx + 1)
                        localStepIndex[id] = next
                        runHandler(props["onChange"], arg: .number(Double(next)), doc: doc, scope: scope)
                    }
                    .controlSize(.small)
                    .disabled(activeIdx >= items.count - 1)
                }
            }
            .padding(10)
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 8))
        }
    }

    private func collectChildText(_ children: [IUINode], scope: [String: IUIValue]) -> String {
        children.map { child in
            switch child {
            case .text(_, let v): return v
            case .expr(_, let expr):
                return ((try? IUIExpressionEvaluator.evaluate(expr, scope: scope)) ?? .null).stringValue
            case .element(_, _, _, let nested):
                return collectChildText(nested, scope: scope)
            }
        }.joined(separator: " ")
    }
}
