import Foundation

/// Exact Swift port of `src/renderer/src/components/chat/streamingReveal.ts` (PR #7).
/// Provides frame-rate independent adaptive pacing and downward-feather viewport interpolation.
public enum StreamingRevealEngine {
    public static let featherMaxPx: Double = 44
    public static let featherMinPx: Double = 14
    public static let mountInstantThreshold: Int = 64
    public static let growthHoldMs: Double = 260
    private static let frameMs: Double = 1000.0 / 60.0

    public struct RevealViewportStep: Equatable, Sendable {
        public let height: Double
        public let featherPx: Double
        public let settled: Bool

        public init(height: Double, featherPx: Double, settled: Bool) {
            self.height = height
            self.featherPx = featherPx
            self.settled = settled
        }
    }

    public static func stepSmoothStreamLength(
        displayed: Int,
        target: Int,
        dtMs: Double,
        finalizing: Bool
    ) -> Int {
        let backlog = target - displayed
        if backlog <= 0 { return target }
        let frames = min(48.0, max(4.0, dtMs)) / frameMs

        if finalizing {
            if backlog <= 6 { return target }
            let catchup = Double(backlog) * (1.0 - pow(1.0 - 0.34, frames))
            let minFinalStep = max(3, Int(ceil(frames * 3.5)))
            return min(target, displayed + max(minFinalStep, Int(catchup.rounded())))
        }

        let base = frames * 1.05
        let catchup = Double(backlog) * (1.0 - pow(1.0 - 0.16, frames))
        let step = max(1, Int(max(base, catchup).rounded()))
        return min(target, displayed + step)
    }

    /// Aligns character reveal length on clean Swift `Character` (extended grapheme cluster)
    /// and short ASCII word boundaries so emoji never split and English words don't flicker mid-word.
    public static func alignStreamBoundary(text: String, current: Int, candidate: Int) -> Int {
        let total = text.count
        if candidate <= current { return min(current, total) }
        if candidate >= total { return total }

        let chars = Array(text)
        var idx = candidate
        if idx < total && isASCIIWord(chars[idx - 1]) && isASCIIWord(chars[idx]) {
            var look = idx
            while look < total && (look - idx) < 5 && isASCIIWord(chars[look]) {
                look += 1
            }
            if look < total && !isASCIIWord(chars[look]) {
                idx = look
            }
        }
        return min(idx, total)
    }

    public static func stepRevealViewport(
        currentHeight: Double,
        currentFeather: Double,
        targetHeight: Double,
        dtMs: Double,
        active: Bool,
        growing: Bool? = nil
    ) -> RevealViewportStep {
        let isGrowing = growing ?? active
        let frames = min(48.0, max(4.0, dtMs)) / frameMs
        let safeTarget = max(0, targetHeight)

        var nextHeight: Double
        if safeTarget <= currentHeight {
            nextHeight = safeTarget
        } else {
            let hDiff = safeTarget - currentHeight
            let lerpRate = active ? 0.18 : 0.30
            let alpha = 1.0 - pow(1.0 - lerpRate, frames)
            nextHeight = hDiff < 0.6 ? safeTarget : currentHeight + hDiff * alpha
        }

        let heightSettled = abs(safeTarget - nextHeight) < 0.6
        if heightSettled { nextHeight = safeTarget }

        var nextFeather: Double
        let keepFeather = active && (isGrowing || !heightSettled)
        if keepFeather {
            let desiredFeather = nextHeight > 0
                ? min(featherMaxPx, max(featherMinPx, nextHeight * 0.48))
                : 0
            let alpha = 1.0 - pow(1.0 - 0.22, frames)
            nextFeather = currentFeather + (desiredFeather - currentFeather) * alpha
        } else {
            nextFeather = currentFeather * pow(0.82, frames)
            if nextFeather < 0.5 { nextFeather = 0 }
        }

        return RevealViewportStep(
            height: nextHeight,
            featherPx: nextFeather,
            settled: !active && heightSettled && nextFeather == 0
        )
    }

    private static func isASCIIWord(_ ch: Character) -> Bool {
        guard let ascii = ch.asciiValue else { return false }
        return (ascii >= 48 && ascii <= 57) || // 0-9
               (ascii >= 65 && ascii <= 90) || // A-Z
               (ascii >= 97 && ascii <= 122) || // a-z
               ascii == 95 // _
    }
}
