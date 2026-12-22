import AppKit
import HermesCore
import Observation
import SwiftUI

// MARK: - 11 Original Hermes Bot Finishes

public struct BotColorSpec: Identifiable, Sendable {
    public let id: String
    public let label: String
    public let hex: UInt32

    public var color: Color {
        Color(
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0
        )
    }
}

public enum HermesFaceCatalog {
    public static let colors: [BotColorSpec] = [
        BotColorSpec(id: "black", label: "Black", hex: 0x000000),
        BotColorSpec(id: "brown", label: "Brown", hex: 0xBD8858),
        BotColorSpec(id: "red", label: "Red", hex: 0xFB515E),
        BotColorSpec(id: "orange", label: "Orange", hex: 0xFF863E),
        BotColorSpec(id: "yellow", label: "Yellow", hex: 0xFFC439),
        BotColorSpec(id: "green", label: "Green", hex: 0x3AC888),
        BotColorSpec(id: "cyan", label: "Cyan", hex: 0x29C8CE),
        BotColorSpec(id: "blue", label: "Blue", hex: 0x5292FF),
        BotColorSpec(id: "violet", label: "Violet", hex: 0x9C77FF),
        BotColorSpec(id: "magenta", label: "Magenta", hex: 0xFA72B1),
        BotColorSpec(id: "gray", label: "Gray", hex: 0xA6AFBC)
    ]

    public static let allShapes: [String] = [
        "blob", "pebble", "bean", "egg", "squircle", "tablet", "capsule", "cylinder",
        "hex", "gem", "crystal", "wedge", "shield", "dome", "arch", "cloud",
        "teardrop", "leaf", "square", "sparkle", "clover", "flower", "heart", "house",
        "star", "pumpkin", "cat", "rabbit", "bear", "frog", "fox", "bat",
        "ghost", "jelly", "mushroom", "bell", "toast", "crown", "tulip", "bow",
        "sun", "comet"
    ]

    private static let eyeDepthMap: [String: Double] = [
        "cat": 22, "rabbit": 15, "bear": 22, "frog": 15, "fox": 17, "bat": 10,
        "capsule": 23, "bean": 23, "blob": 23, "ghost": 23, "jelly": 22,
        "mushroom": 16, "bell": 20, "toast": 22, "crown": 13, "tulip": 17,
        "bow": 14, "sun": 22, "comet": 20, "arch": 24, "egg": 23, "pebble": 23,
        "sparkle": 13, "star": 16, "cloud": 14, "teardrop": 16, "leaf": 18,
        "flower": 20, "clover": 20, "wedge": 19, "shield": 20, "gem": 21,
        "heart": 20, "house": 23, "crystal": 23
    ]

    public static func eyeDepth(for shape: String) -> Double {
        eyeDepthMap[shape] ?? 28
    }

    public static func colorSpec(for id: String) -> BotColorSpec {
        colors.first { $0.id == id } ?? colors[8] // violet fallback
    }

    // MARK: - 42 Exact Contours (100x100 viewport, ported from faceShell.ts)

    private static func oval(_ w: Double, _ h: Double, power: Double = 1.0, taper: Double = 0.0) -> [CGPoint] {
        func signedPow(_ x: Double) -> Double {
            (x < 0 ? -1.0 : (x > 0 ? 1.0 : 0.0)) * pow(abs(x), power)
        }
        return (0..<32).map { i in
            let a = (Double.pi * 2.0 * Double(i)) / 32.0
            let y = signedPow(sin(a))
            return CGPoint(x: w * signedPow(cos(a)) * (1.0 + taper * y), y: h * y)
        }
    }

    private static func petals(_ n: Int, inner: Double, start: Double = -Double.pi / 2.0) -> [CGPoint] {
        (0..<(2 * n)).map { i in
            let a = start + (Double(i) * Double.pi) / Double(n)
            let r = (i % 2 == 1) ? inner : 45.0
            return CGPoint(x: r * cos(a), y: r * sin(a))
        }
    }

    private static func pair(_ points: (Double, Double)...) -> [CGPoint] {
        let right = points.map { CGPoint(x: $0.0, y: $0.1) }
        guard right.count > 2 else { return right }
        let mirrored = right[1..<(right.count - 1)].reversed().map { CGPoint(x: -$0.x, y: $0.y) }
        return right + mirrored
    }

    private static let contours: [String: [CGPoint]] = [
        "blob": oval(43, 39, power: 0.92, taper: 0.16),
        "pebble": oval(45, 33, power: 0.83, taper: -0.18),
        "bean": [
            CGPoint(x: -40, y: -6), CGPoint(x: -28, y: -34), CGPoint(x: -7, y: -40),
            CGPoint(x: 19, y: -31), CGPoint(x: 40, y: -16), CGPoint(x: 42, y: 10),
            CGPoint(x: 29, y: 34), CGPoint(x: 6, y: 39), CGPoint(x: -29, y: 31),
            CGPoint(x: -42, y: 14)
        ],
        "egg": oval(36, 45, power: 1.0, taper: 0.2),
        "squircle": oval(42, 42, power: 0.43),
        "tablet": oval(45, 33, power: 0.35),
        "capsule": oval(33, 45, power: 0.7),
        "cylinder": pair((0, -43), (29, -38), (36, -30), (36, 29), (29, 37), (0, 42)),
        "hex": pair((0, -42), (34, -36), (46, 0), (34, 36), (0, 42)),
        "gem": pair((0, -46), (14, -38), (40, -12), (44, 0), (34, 17), (12, 39), (0, 46)),
        "crystal": pair((0, -42), (22, -37), (42, -16), (35, 18), (13, 41), (0, 45)),
        "wedge": oval(37, 40, power: 0.62, taper: 0.41),
        "shield": pair((0, -43), (39, -29), (36, 15), (18, 36), (0, 46)),
        "dome": pair((0, -39), (28, -29), (43, 4), (40, 31), (0, 36)),
        "arch": pair((0, -45), (27, -34), (35, -10), (35, 32), (29, 40), (0, 41)),
        "cloud": pair((0, -38), (15, -33), (24, -16), (35, -15), (46, -4), (47, 11), (40, 25), (22, 31), (0, 31)),
        "teardrop": pair((0, -47), (13, -32), (35, -4), (36, 20), (20, 39), (0, 44)),
        "leaf": [
            CGPoint(x: -31, y: -14), CGPoint(x: -7, y: -32), CGPoint(x: 33, y: -37),
            CGPoint(x: 40, y: -3), CGPoint(x: 30, y: 26), CGPoint(x: 4, y: 40),
            CGPoint(x: -23, y: 36), CGPoint(x: -38, y: 16)
        ],
        "square": oval(39, 39, power: 0.23),
        "sparkle": petals(4, inner: 26),
        "clover": pair((0, -27), (15, -39), (32, -36), (41, -17), (32, 0), (40, 19), (32, 34), (16, 40), (0, 32)),
        "flower": petals(7, inner: 35),
        "heart": pair((0, -27), (18, -38), (38, -31), (44, -7), (34, 16), (0, 43)),
        "house": pair((0, -44), (16, -37), (40, -15), (39, 32), (34, 39), (0, 40)),
        "star": petals(5, inner: 30),
        "pumpkin": pair((0, -34), (18, -37), (39, -24), (46, 0), (38, 26), (16, 36), (0, 33)),
        "cat": pair((0, -27), (16, -25), (33, -42), (37, -18), (42, 8), (32, 28), (0, 36)),
        "rabbit": pair((0, -23), (9, -26), (15, -45), (22, -46), (27, -36), (24, -15), (35, 6), (29, 30), (0, 39)),
        "bear": pair((0, -31), (14, -29), (26, -39), (40, -36), (43, -23), (35, -12), (40, 8), (30, 29), (0, 37)),
        "frog": pair((0, -22), (21, -35), (34, -30), (38, -13), (45, 6), (32, 26), (0, 31)),
        "fox": pair((0, -25), (14, -23), (38, -37), (31, -6), (44, 7), (23, 24), (0, 40)),
        "bat": pair((0, -25), (22, -17), (44, -26), (44, 4), (34, 29), (21, 26), (0, 38)),
        "ghost": pair((0, -40), (25, -31), (36, -10), (37, 34), (26, 40), (15, 31), (0, 41)),
        "jelly": pair((0, -37), (28, -27), (41, 0), (40, 21), (32, 35), (21, 28), (11, 39), (0, 30)),
        "mushroom": pair((0, -39), (21, -31), (39, -10), (44, 9), (29, 17), (25, 35), (0, 40)),
        "bell": pair((0, -45), (8, -36), (25, -25), (33, 3), (43, 25), (19, 31), (0, 40)),
        "toast": pair((0, -36), (27, -36), (42, -24), (42, -12), (33, -4), (32, 32), (0, 36)),
        "crown": pair((0, -41), (18, -19), (43, -32), (39, 4), (31, 30), (0, 34)),
        "tulip": pair((0, -39), (15, -24), (34, -35), (39, -4), (30, 23), (0, 41)),
        "bow": pair((0, -22), (32, -35), (43, -27), (43, 27), (32, 35), (0, 22)),
        "sun": petals(12, inner: 36),
        "comet": [
            CGPoint(x: -42, y: 2), CGPoint(x: -29, y: -23), CGPoint(x: 3, y: -31),
            CGPoint(x: 41, y: -38), CGPoint(x: 36, y: -7), CGPoint(x: 20, y: 26),
            CGPoint(x: -8, y: 37), CGPoint(x: -34, y: 26)
        ]
    ]

    /// Projects contour with subtle 3D meridian depth (ported from `silhouette` in `faceShell.ts`).
    public static func silhouette(shape: String, yaw: Double, pitch: Double) -> [CGPoint] {
        let base = contours[shape] ?? contours["squircle"]!
        let c = cos(yaw), s = sin(yaw), u = sin(pitch), v = cos(pitch)
        let ring = base.map { pt in
            CGPoint(x: pt.x * c, y: pt.y * v - pt.x * s * u)
        }
        let depthX = 31.0 * s
        let depthY = 31.0 * c * u
        let n = ring.count
        return (0..<n).map { i in
            let pt = ring[i]
            let a = ring[(i + n - 1) % n]
            let b = ring[(i + 1) % n]
            let nx = b.y - a.y
            let ny = a.x - b.x
            let normal = max(0.0001, hypot(nx, ny))
            let support = (nx * pt.x + ny * pt.y) / normal
            let thickness = min(1.0, max(0.0, support / 30.0))
            let angle = atan2((nx * depthX + ny * depthY) * thickness, normal * max(25.0, support))
            return CGPoint(
                x: pt.x * cos(angle) + depthX * thickness * sin(angle),
                y: pt.y * cos(angle) + depthY * thickness * sin(angle)
            )
        }
    }

    /// Closed Centripetal Catmull-Rom spline converted to Cubic Bézier path (matches `d3-shape` `curveCatmullRomClosed`).
    public static func closedCatmullRomPath(_ points: [CGPoint]) -> Path {
        var path = Path()
        let n = points.count
        guard n >= 3 else { return path }
        path.move(to: points[0])
        for i in 0..<n {
            let p0 = points[(i - 1 + n) % n]
            let p1 = points[i]
            let p2 = points[(i + 1) % n]
            let p3 = points[(i + 2) % n]

            let cp1 = CGPoint(
                x: p1.x + (p2.x - p0.x) / 6.0,
                y: p1.y + (p2.y - p0.y) / 6.0
            )
            let cp2 = CGPoint(
                x: p2.x - (p3.x - p1.x) / 6.0,
                y: p2.y - (p3.y - p1.y) / 6.0
            )
            path.addCurve(to: p2, control1: cp1, control2: cp2)
        }
        path.closeSubpath()
        return path
    }

    // MARK: - Thought Pose Keyframes (ported from faceThought.ts)

    public struct ThoughtPose {
        let yaw: Double
        let pitch: Double
        let tilt: Double
        let lift: Double
        let eyeOffset: Double
    }

    private static let thoughtPoses: [(Double, Double, Double, Double, Double, Double)] = [
        (0.00,  0.00,  0.00,  0.00,  0.0,  0.0),
        (0.38, -0.32, -0.24, -0.08,  1.7,  1.6),
        (1.05, -0.32, -0.24, -0.08,  1.7,  1.6),
        (1.33,  0.38, -0.18,  0.05,  2.3, -1.5),
        (1.73,  0.38, -0.18,  0.05,  2.3, -1.5),
        (2.05,  0.08,  0.08,  0.00, -1.2,  0.0),
        (2.32,  0.06, -0.06,  0.00,  1.0,  0.0),
        (2.88,  0.06, -0.06,  0.00,  1.0,  0.0),
        (3.36,  0.26, -0.28,  0.09,  2.5, -1.8),
        (4.22,  0.26, -0.28,  0.09,  2.5, -1.8),
        (4.50, -0.12, -0.13, -0.02,  0.3,  0.3),
        (4.78,  0.19, -0.16,  0.04,  0.8, -0.8),
        (5.32, -0.38,  0.08, -0.09, -1.0,  1.7),
        (5.97, -0.38,  0.08, -0.09, -1.0,  1.7),
        (6.26, -0.17, -0.22, -0.04,  2.0,  0.7),
        (6.96, -0.17, -0.22, -0.04,  2.0,  0.7),
        (7.41,  0.00,  0.00,  0.00,  0.0,  0.0),
        (7.85,  0.00,  0.00,  0.00,  0.0,  0.0)
    ]

    public static func thoughtPose(seconds: Double) -> ThoughtPose {
        let duration = thoughtPoses.last!.0
        let side: Double = (Int(floor(seconds / duration)) % 2 == 1) ? -1.0 : 1.0
        let t = seconds.truncatingRemainder(dividingBy: duration)
        var i = 1
        while i < thoughtPoses.count - 1 && t > thoughtPoses[i].0 {
            i += 1
        }
        let a = thoughtPoses[i - 1]
        let b = thoughtPoses[i]
        let u = (t - a.0) / max(0.0001, b.0 - a.0)
        let mix = u * u * (3.0 - 2.0 * u)
        return ThoughtPose(
            yaw: side * (a.1 + mix * (b.1 - a.1)),
            pitch: a.2 + mix * (b.2 - a.2),
            tilt: side * (a.3 + mix * (b.3 - a.3)),
            lift: a.4 + mix * (b.4 - a.4),
            eyeOffset: side * (a.5 + mix * (b.5 - a.5))
        )
    }
}

// MARK: - Window-Wide Cursor Gaze Tracker

@MainActor
@Observable
public final class CursorGazeTracker {
    public static let shared = CursorGazeTracker()
    public var normalizedX: Double = 0.25
    public var normalizedY: Double = -0.10
    private var monitor: Any?

    private init() {
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] event in
            if let window = event.window {
                let frame = window.frame
                if frame.width > 0, frame.height > 0 {
                    let loc = event.locationInWindow
                    let nx = max(-1.0, min(1.0, (loc.x / frame.width - 0.5) * 2.0))
                    // macOS window Y grows upward; face pitch expects downward positive
                    let ny = max(-1.0, min(1.0, (0.5 - loc.y / frame.height) * 2.0))
                    Task { @MainActor in
                        self?.normalizedX = nx
                        self?.normalizedY = ny
                    }
                }
            }
            return event
        }
    }
}

// MARK: - Native SwiftUI HermesFaceView

public struct HermesFaceView: View {
    public let avatar: BotAvatarConfig
    public let state: BotFaceState
    public let size: CGFloat
    public let animated: Bool
    public let followCursor: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    private let gaze = CursorGazeTracker.shared

    public init(
        avatar: BotAvatarConfig,
        state: BotFaceState = .idle,
        size: CGFloat = 36,
        animated: Bool = true,
        followCursor: Bool = true
    ) {
        self.avatar = avatar
        self.state = state
        self.size = size
        self.animated = animated
        self.followCursor = followCursor
    }

    public var body: some View {
        let shouldAnimate = animated && !reduceMotion
        TimelineView(.animation(minimumInterval: shouldAnimate ? (1.0 / 30.0) : 60.0, paused: !shouldAnimate)) { timeline in
            Canvas { context, canvasSize in
                let t = shouldAnimate ? timeline.date.timeIntervalSinceReferenceDate : 0.0
                let gx = (followCursor && !reduceMotion) ? gaze.normalizedX : 0.35
                let gy = (followCursor && !reduceMotion) ? gaze.normalizedY : -0.12
                drawFace(in: &context, canvasSize: canvasSize, time: t, gazeX: gx, gazeY: gy)
            }
        }
        .frame(width: size, height: size)
        .accessibilityLabel(Text(avatar.shape))
    }

    private func smooth(_ value: Double) -> Double {
        let t = min(1.0, max(0.0, value))
        return t * t * (3.0 - 2.0 * t)
    }

    private func boundedLook(_ gazeVal: Double, pose: Double, range: Double, low: Double, high: Double) -> Double {
        let base = min(high, max(low, pose))
        let target = base + gazeVal * min(range, gazeVal > 0 ? high - base : base - low)
        return max(low, min(high, target))
    }

    private func drawFace(in ctx: inout GraphicsContext, canvasSize: CGSize, time: Double, gazeX: Double, gazeY: Double) {
        let scaleFactor = min(canvasSize.width, canvasSize.height) / 100.0
        let thought = (state == .thinking) ? HermesFaceCatalog.thoughtPose(seconds: time) : nil

        let yaw = thought.map { boundedLook(gazeX, pose: $0.yaw, range: 0.52, low: -0.65, high: 0.65) } ?? (gazeX * 0.52)
        let pitch = thought.map { boundedLook(gazeY, pose: $0.pitch, range: 0.41, low: -0.58, high: 0.41) }
            ?? (gazeY * 0.41 + (state == .sleeping ? 0.17 : 0.0))

        let sway: Double
        if let thought {
            sway = thought.tilt
        } else if state == .happy {
            sway = 0.12 * sin(time * 5.0)
        } else if state == .working {
            sway = 0.06 * sin(time * 8.0)
        } else {
            sway = 0.0
        }

        let lift: Double
        if let thought {
            lift = thought.lift
        } else if state == .blocked {
            lift = abs(sin(time * 2.0)) * 3.0
        } else {
            lift = 1.2 * sin(time * 2.4)
        }

        var bodyCtx = ctx
        bodyCtx.scaleBy(x: scaleFactor, y: scaleFactor)
        bodyCtx.translateBy(x: 50.0, y: 50.0 - lift)
        bodyCtx.rotate(by: Angle(radians: sway + (state == .blocked ? 0.17 : 0.0)))
        let shapeScale: Double = (avatar.shape == "cat" || avatar.shape == "rabbit" || avatar.shape == "comet") ? 0.92 : 0.98
        bodyCtx.scaleBy(x: shapeScale, y: shapeScale)

        // Resolve body paint (dark-mode neutral black adapts nicely unless black eyes forced)
        let bodyPaint: Color
        if avatar.color == "black" {
            if avatar.eyes == .black {
                bodyPaint = Color(red: 0x81 / 255.0, green: 0x81 / 255.0, blue: 0x81 / 255.0)
            } else {
                bodyPaint = (colorScheme == .dark) ? .white : .black
            }
        } else {
            bodyPaint = HermesFaceCatalog.colorSpec(for: avatar.color).color
        }

        let contourPoints = HermesFaceCatalog.silhouette(shape: avatar.shape, yaw: yaw, pitch: pitch)
        let bodyPath = HermesFaceCatalog.closedCatmullRomPath(contourPoints)
        bodyCtx.fill(bodyPath, with: .color(bodyPaint))
        bodyCtx.clip(to: bodyPath)

        // Draw eyes projected on curved face plane
        let depth = HermesFaceCatalog.eyeDepth(for: avatar.shape)
        let sideBlend = smooth((abs(yaw) - 0.65) / 0.9)
        let radius = depth + (26.0 - depth) * sideBlend
        bodyCtx.translateBy(x: radius * sin(yaw), y: 1.0 + radius * cos(yaw) * sin(pitch))
        bodyCtx.rotate(by: Angle(radians: -sin(yaw) * sin(pitch)))
        let eyeScale = depth < 20.0 ? 0.86 : 1.0
        bodyCtx.scaleBy(x: cos(yaw) * eyeScale, y: cos(pitch) * eyeScale)

        let whiteEyes: Bool
        switch avatar.eyes {
        case .white: whiteEyes = true
        case .black: whiteEyes = false
        case .auto:
            whiteEyes = (avatar.color == "black" && colorScheme != .dark)
        }
        let eyeInk: Color = whiteEyes ? .white : .black
        let blink = min(1.0, abs(time.truncatingRemainder(dividingBy: 4.25) - 3.9) * 11.0)
        let eyeOffset = thought?.eyeOffset ?? 0.0

        for side in [-1.0, 1.0] {
            let horizon = (side * yaw > 0) ? 1.02 : (Double.pi / 2.0)
            guard abs(yaw) < horizon else { continue }
            let widthFactor = smooth((horizon - abs(yaw)) / 0.36)
            var eyeCtx = bodyCtx
            eyeCtx.translateBy(x: side * 11.5, y: -side * eyeOffset)
            eyeCtx.scaleBy(x: (1.0 - side * 0.23 * yaw) * widthFactor, y: 1.0)

            if state == .happy || state == .sleeping {
                let d: Double = (state == .sleeping) ? -1.0 : 1.0
                var arc = Path()
                arc.move(to: CGPoint(x: -4.5, y: 2.0 * d))
                arc.addQuadCurve(to: CGPoint(x: 4.5, y: 2.0 * d), control: CGPoint(x: 0, y: -5.0 * d))
                eyeCtx.stroke(arc, with: .color(eyeInk), style: StrokeStyle(lineWidth: 4.6, lineCap: .round))
            } else {
                var height = 9.6
                if state == .working { height = 6.8 }
                if state == .blocked { height = 11.0 }
                if state == .streaming { height = 8.3 + 2.6 * sin(time * 9.0 + side) }
                let h = 1.5 + (height - 1.5) * blink
                let rect = CGRect(x: -4.5, y: -h, width: 9.0, height: 2.0 * h)
                let pill = Path(roundedRect: rect, cornerRadius: 4.5)
                eyeCtx.fill(pill, with: .color(eyeInk))
            }
        }
    }
}
