import AppKit
import HermesCore
import SwiftUI

// MARK: - Tap Spring Press Style (mirrors globals.css `.press` & `.press-icon`)

public struct HermesPressButtonStyle: ButtonStyle {
    public let pressedScale: CGFloat

    public init(pressedScale: CGFloat = 0.96) {
        self.pressedScale = pressedScale
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? pressedScale : 1.0)
            .animation(.spring(response: 0.24, dampingFraction: 0.78), value: configuration.isPressed)
    }
}

public extension View {
    /// Applies macOS pointing-hand cursor on hover without sticking.
    func hermesPointerCursor(_ enabled: Bool = true) -> some View {
        modifier(HermesPointerCursorModifier(enabled: enabled))
    }
}

private struct HermesPointerCursorModifier: ViewModifier {
    let enabled: Bool
    @State private var isInside = false

    func body(content: Content) -> some View {
        content
            .onHover { hovering in
                guard enabled else { return }
                if hovering && !isInside {
                    isInside = true
                    NSCursor.pointingHand.push()
                } else if !hovering && isInside {
                    isInside = false
                    NSCursor.pop()
                }
            }
            .onDisappear {
                if isInside {
                    isInside = false
                    NSCursor.pop()
                }
            }
    }
}

// MARK: - Floating 36px Round Icon Button (mirrors Electron `IconButton round` in Sidebar header)

public struct HermesRoundFloatingIconButton: View {
    let systemName: String
    let help: String
    let active: Bool
    let action: () -> Void
    @State private var isHovered = false

    public init(systemName: String, help: String, active: Bool = false, action: @escaping () -> Void) {
        self.systemName = systemName
        self.help = help
        self.active = active
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 14.5, weight: .medium))
                .foregroundStyle((isHovered || active) ? HermesTheme.ink : HermesTheme.inkSecondary)
                .frame(width: 36, height: 36)
                .background((isHovered || active) ? HermesTheme.composerHover : HermesTheme.composer, in: Circle())
                .overlay(Circle().stroke(HermesTheme.ring, lineWidth: 0.5))
                .shadow(color: .black.opacity(0.08), radius: 8, y: 2)
                .animation(.easeOut(duration: 0.12), value: isHovered)
        }
        .buttonStyle(HermesPressButtonStyle(pressedScale: 0.90))
        .onHover { isHovered = $0 }
        .hermesPointerCursor()
        .help(help)
    }
}

// MARK: - Quiet Icon Button (mirrors Electron `IconButton` in ChatHeader / Composer / InfoPanel)

public struct HermesQuietIconButton: View {
    let systemName: String
    let help: String
    let size: CGFloat
    let iconSize: CGFloat
    let tint: Color?
    let active: Bool
    let disabled: Bool
    let action: () -> Void
    @State private var isHovered = false

    public init(
        systemName: String,
        help: String,
        size: CGFloat = 32,
        iconSize: CGFloat = 14,
        tint: Color? = nil,
        active: Bool = false,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) {
        self.systemName = systemName
        self.help = help
        self.size = size
        self.iconSize = iconSize
        self.tint = tint
        self.active = active
        self.disabled = disabled
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: iconSize, weight: .medium))
                .foregroundStyle(resolvedForeground)
                .frame(width: size, height: size)
                .background(resolvedBackground, in: Circle())
                .animation(.easeOut(duration: 0.12), value: isHovered)
        }
        .buttonStyle(HermesPressButtonStyle(pressedScale: 0.90))
        .disabled(disabled)
        .opacity(disabled ? 0.35 : 1.0)
        .onHover { isHovered = $0 }
        .hermesPointerCursor(!disabled)
        .help(help)
    }

    private var resolvedForeground: Color {
        if let tint { return tint }
        return (isHovered || active) ? HermesTheme.ink : HermesTheme.inkSecondary
    }

    private var resolvedBackground: Color {
        if active { return HermesTheme.active }
        return isHovered ? HermesTheme.hover : Color.clear
    }
}

// MARK: - Hover-Aware Menu Button (fixes SwiftUI Menu lacking hover halo & pointer cursor)

public struct HermesHoverMenuButton<MenuContent: View>: View {
    public enum Style {
        case roundFloating // 36px floating white circle (Sidebar +)
        case quiet(size: CGFloat = 32, iconSize: CGFloat = 14) // Transparent until hovered (ChatHeader ···, Composer +)
        case rowAction // 26px hover circle inside sidebar rows
    }

    let systemName: String
    let help: String
    let style: Style
    @ViewBuilder let menuContent: () -> MenuContent
    @State private var isHovered = false

    public init(
        systemName: String,
        help: String,
        style: Style = .quiet(),
        @ViewBuilder menuContent: @escaping () -> MenuContent
    ) {
        self.systemName = systemName
        self.help = help
        self.style = style
        self.menuContent = menuContent
    }

    public var body: some View {
        Menu {
            menuContent()
        } label: {
            labelView
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .onHover { isHovered = $0 }
        .hermesPointerCursor()
        .help(help)
    }

    @ViewBuilder
    private var labelView: some View {
        switch style {
        case .roundFloating:
            Image(systemName: systemName)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(isHovered ? HermesTheme.ink : HermesTheme.inkSecondary)
                .frame(width: 36, height: 36)
                .background(isHovered ? HermesTheme.composerHover : HermesTheme.composer, in: Circle())
                .overlay(Circle().stroke(HermesTheme.ring, lineWidth: 0.5))
                .shadow(color: .black.opacity(0.08), radius: 8, y: 2)
                .animation(.easeOut(duration: 0.12), value: isHovered)

        case .quiet(let size, let iconSize):
            Image(systemName: systemName)
                .font(.system(size: iconSize, weight: .medium))
                .foregroundStyle(isHovered ? HermesTheme.ink : HermesTheme.inkSecondary)
                .frame(width: size, height: size)
                .background(isHovered ? HermesTheme.hover : Color.clear, in: Circle())
                .animation(.easeOut(duration: 0.12), value: isHovered)

        case .rowAction:
            Image(systemName: systemName)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(isHovered ? HermesTheme.ink : HermesTheme.inkSecondary)
                .frame(width: 26, height: 26)
                .background(isHovered ? HermesTheme.active : Color.clear, in: Circle())
                .animation(.easeOut(duration: 0.12), value: isHovered)
        }
    }
}

// MARK: - Surface / Soft Pill Button (mirrors Electron `Button.tsx`)

public struct HermesSurfaceButton<Label: View>: View {
    public enum Variant {
        case primary
        case secondary
        case surface
        case floatingCapsule
    }

    let variant: Variant
    let height: CGFloat
    let cornerRadius: CGFloat?
    let fullWidth: Bool
    let disabled: Bool
    let action: () -> Void
    @ViewBuilder let label: () -> Label
    @State private var isHovered = false

    public init(
        variant: Variant = .surface,
        height: CGFloat = 32,
        cornerRadius: CGFloat? = nil,
        fullWidth: Bool = false,
        disabled: Bool = false,
        action: @escaping () -> Void,
        @ViewBuilder label: @escaping () -> Label
    ) {
        self.variant = variant
        self.height = height
        self.cornerRadius = cornerRadius
        self.fullWidth = fullWidth
        self.disabled = disabled
        self.action = action
        self.label = label
    }

    public var body: some View {
        let radius = cornerRadius ?? (height / 2)
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        Button(action: action) {
            label()
                .foregroundStyle(foregroundColor)
                .padding(.horizontal, 12)
                .frame(maxWidth: fullWidth ? .infinity : nil)
                .frame(height: height)
                .background(backgroundColor, in: shape)
                .overlay(shape.stroke(borderColor, lineWidth: 0.5))
                .shadow(color: shadowColor, radius: shadowRadius, y: shadowY)
                .animation(.easeOut(duration: 0.12), value: isHovered)
        }
        .buttonStyle(HermesPressButtonStyle(pressedScale: 0.96))
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1.0)
        .onHover { isHovered = $0 }
        .hermesPointerCursor(!disabled)
    }

    private var foregroundColor: Color {
        switch variant {
        case .primary: return HermesTheme.main
        case .secondary, .surface, .floatingCapsule: return HermesTheme.ink
        }
    }

    private var backgroundColor: Color {
        switch variant {
        case .primary:
            return isHovered ? HermesTheme.sendHover : HermesTheme.ink
        case .secondary:
            return isHovered ? HermesTheme.active : HermesTheme.rowHover
        case .surface:
            return isHovered ? HermesTheme.composerHover : HermesTheme.surface
        case .floatingCapsule:
            return isHovered ? HermesTheme.composerHover : HermesTheme.composer
        }
    }

    private var borderColor: Color {
        switch variant {
        case .primary: return .clear
        case .secondary: return HermesTheme.lineStrong
        case .surface: return HermesTheme.line
        case .floatingCapsule: return HermesTheme.ring
        }
    }

    private var shadowColor: Color {
        switch variant {
        case .floatingCapsule: return .black.opacity(0.07)
        case .surface: return .black.opacity(0.04)
        case .primary, .secondary: return .clear
        }
    }

    private var shadowRadius: CGFloat {
        variant == .floatingCapsule ? 8 : 2
    }

    private var shadowY: CGFloat {
        variant == .floatingCapsule ? 2 : 1
    }
}

// MARK: - Shimmering Rotating Thinking Phrase (mirrors ThinkingPhrase.tsx + TypingIndicator.tsx)

public struct HermesThinkingShimmerView: View {
    let customLabel: String?
    let l10n: L10n

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phraseIndex: Int = 0
    @State private var pulseDim: Bool = false

    private static let zhPhrases = [
        "思考中",
        "琢磨一下",
        "理清线索",
        "梳理思路",
        "换个角度看看",
        "拼合信息",
        "再推敲一下"
    ]

    private static let enPhrases = [
        "Thinking",
        "Mulling it over",
        "Connecting the dots",
        "Untangling a thought",
        "Trying another angle",
        "Piecing it together",
        "Turning it over"
    ]

    public init(customLabel: String? = nil, l10n: L10n) {
        self.customLabel = customLabel
        self.l10n = l10n
    }

    private var displayPhrase: String {
        if let customLabel, !customLabel.isEmpty,
           customLabel != "思考中…", customLabel != "Thinking…" {
            return customLabel
        }
        let pool = l10n.isChinese ? Self.zhPhrases : Self.enPhrases
        return pool[phraseIndex % pool.count]
    }

    public var body: some View {
        Text(displayPhrase)
            .font(.system(size: 13.5, weight: .medium))
            .foregroundStyle(HermesTheme.ink)
            .opacity(reduceMotion ? 0.72 : (pulseDim ? 0.52 : 1.0))
            .animation(
                reduceMotion ? nil : .easeInOut(duration: 0.85).repeatForever(autoreverses: true),
                value: pulseDim
            )
            .padding(.vertical, 6)
            .onAppear {
                pulseDim = true
            }
            .task {
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 7_000_000_000)
                    guard !Task.isCancelled else { break }
                    phraseIndex += 1
                }
            }
    }
}
