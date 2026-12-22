import AppKit
import SwiftUI

/// Exact 1:1 design token system ported from Electron `src/renderer/src/styles/globals.css`
/// (Daylight / Grok Bot Sand light palette + matching dark palette).
public enum HermesTheme {
    // Adaptive NSColor-backed SwiftUI Color helper
    private static func adaptive(light: UInt32, lightAlpha: CGFloat = 1.0, dark: UInt32, darkAlpha: CGFloat = 1.0) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let hex = isDark ? dark : light
            let alpha = isDark ? darkAlpha : lightAlpha
            let r = CGFloat((hex >> 16) & 0xFF) / 255.0
            let g = CGFloat((hex >> 8) & 0xFF) / 255.0
            let b = CGFloat(hex & 0xFF) / 255.0
            return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
        })
    }

    // Neutrals (Light: OpenMausBot Daylight / Dark: globals.css [data-theme='dark'])
    public static let canvas = adaptive(light: 0xF5F5F5, dark: 0x0E0E0E)
    public static let panel = adaptive(light: 0xF5F5F5, dark: 0x0E0E0E)
    public static let main = adaptive(light: 0xFCFCFC, dark: 0x121212)
    public static let composer = adaptive(light: 0xFCFCFC, dark: 0x1F1F1F)
    public static let composerHover = adaptive(light: 0xEBEBEB, dark: 0x2B2B2B)
    public static let raised = adaptive(light: 0xEBEBEB, dark: 0x202020)
    public static let surface = adaptive(light: 0xFFFFFF, dark: 0x1F1F1F)
    public static let sunken = adaptive(light: 0xE9E9E9, dark: 0x1B1B1B)
    public static let control = adaptive(light: 0xE3E3E3, dark: 0x282828)

    public static let bubble = adaptive(light: 0xEFEFEF, dark: 0x1B1B1B)
    public static let bubbleUser = adaptive(light: 0x1C1C1C, dark: 0x3B3B3B)
    public static let bubbleUserInk = adaptive(light: 0xFFFFFF, dark: 0xF5F5F5)
    public static let sendHover = adaptive(light: 0x363636, dark: 0xDBDBDB)
    public static let sendDisabledFill = adaptive(light: 0x1C1C1C, lightAlpha: 0.15, dark: 0xF5F5F5, darkAlpha: 0.13)

    public static let hover = adaptive(light: 0x1C1C1C, lightAlpha: 0.06, dark: 0xF5F5F5, darkAlpha: 0.06)
    public static let rowHover = adaptive(light: 0x1C1C1C, lightAlpha: 0.05, dark: 0xF5F5F5, darkAlpha: 0.05)
    public static let active = adaptive(light: 0x1C1C1C, lightAlpha: 0.09, dark: 0xF5F5F5, darkAlpha: 0.08)
    public static let line = adaptive(light: 0x1C1C1C, lightAlpha: 0.08, dark: 0xF5F5F5, darkAlpha: 0.08)
    public static let lineStrong = adaptive(light: 0x1C1C1C, lightAlpha: 0.14, dark: 0x383838, darkAlpha: 1.0)
    public static let ring = adaptive(light: 0x1C1C1C, lightAlpha: 0.10, dark: 0xF5F5F5, darkAlpha: 0.10)
    public static let ringHover = adaptive(light: 0x1C1C1C, lightAlpha: 0.22, dark: 0xF5F5F5, darkAlpha: 0.22)

    public static let ink = adaptive(light: 0x1C1C1C, dark: 0xF5F5F5)
    public static let inkSecondary = adaptive(light: 0x1C1C1C, lightAlpha: 0.68, dark: 0xF5F5F5, darkAlpha: 0.66)
    public static let inkMuted = adaptive(light: 0x1C1C1C, lightAlpha: 0.56, dark: 0xF5F5F5, darkAlpha: 0.57)
    public static let inkFaint = adaptive(light: 0x1C1C1C, lightAlpha: 0.34, dark: 0xF5F5F5, darkAlpha: 0.34)

    // Accent — Grok Bot Sand blue
    public static let accent500 = Color(red: 0x1E / 255.0, green: 0x86 / 255.0, blue: 0xFC / 255.0)
    public static let accent600 = Color(red: 0x16 / 255.0, green: 0x80 / 255.0, blue: 0xF3 / 255.0)
    public static let accentSoft = adaptive(light: 0xEFF6FF, dark: 0x1084FE, darkAlpha: 0.14)

    // Status — Grok Bot Sand status palette
    public static let statusOnline = Color(red: 0x14 / 255.0, green: 0xC1 / 255.0, blue: 0x6F / 255.0)
    public static let statusBusy = Color(red: 0x1E / 255.0, green: 0x86 / 255.0, blue: 0xFC / 255.0)
    public static let statusAttention = Color(red: 0xF5 / 255.0, green: 0x93 / 255.0, blue: 0x12 / 255.0)
    public static let statusAttentionInk = adaptive(light: 0x95620A, dark: 0xFF9800)
    public static let statusOffline = Color(red: 0x95 / 255.0, green: 0x95 / 255.0, blue: 0x95 / 255.0)
    public static let statusError = Color(red: 0xE7 / 255.0, green: 0x2E / 255.0, blue: 0x3B / 255.0)
    public static let statusErrorInk = adaptive(light: 0xC32F37, dark: 0xFF5667)

    public static let headerHeight: CGFloat = 54
    public static let sidebarCollapsedWidth: CGFloat = 88
    public static let sidebarCollapseThreshold: CGFloat = 176
    public static let sidebarMinWidth: CGFloat = 200
    public static let sidebarDefaultWidth: CGFloat = 248
    public static let sidebarMaxWidth: CGFloat = 340
    public static let infoPanelMinWidth: CGFloat = 260
    public static let infoPanelDefaultWidth: CGFloat = 304
    public static let infoPanelMaxWidth: CGFloat = 420
}

/// Asymmetric rounded-rectangle shape matching Electron `MessageBubble.tsx`:
/// `rounded-[18px]` with `rounded-ee-[6px]` (user) or `rounded-es-[6px]` (assistant) when grouped.
public struct BubbleTailShape: Shape {
    public var topLeading: CGFloat
    public var topTrailing: CGFloat
    public var bottomLeading: CGFloat
    public var bottomTrailing: CGFloat

    public init(topLeading: CGFloat = 18, topTrailing: CGFloat = 18, bottomLeading: CGFloat = 18, bottomTrailing: CGFloat = 18) {
        self.topLeading = topLeading
        self.topTrailing = topTrailing
        self.bottomLeading = bottomLeading
        self.bottomTrailing = bottomTrailing
    }

    public func path(in rect: CGRect) -> Path {
        UnevenRoundedRectangle(
            cornerRadii: RectangleCornerRadii(
                topLeading: topLeading,
                bottomLeading: bottomLeading,
                bottomTrailing: bottomTrailing,
                topTrailing: topTrailing
            ),
            style: .continuous
        ).path(in: rect)
    }
}

/// Frameless draggable titlebar region helper (mirrors Electron `-webkit-app-region: drag`).
public struct WindowDragArea: NSViewRepresentable {
    public init() {}
    public func makeNSView(context: Context) -> NSView {
        WindowDragNSView()
    }
    public func updateNSView(_ nsView: NSView, context: Context) {}
}

private final class WindowDragNSView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }
    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}
