import { closesCodeFence, codeFence } from './markdownMedia'

export const STREAM_FEATHER_MAX_PX = 44
export const STREAM_FEATHER_MIN_PX = 14
export const STREAM_MOUNT_INSTANT_THRESHOLD = 64
export const STREAM_GROWTH_HOLD_MS = 260

const FRAME_MS = 1000 / 60

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/**
 * Frame-rate independent adaptive pacing for streaming text catch-up.
 * Smooths bursty SSE arrivals while keeping visual lag tight and finishing cleanly.
 */
export function stepSmoothStreamLength(
  displayed: number,
  target: number,
  dtMs: number,
  finalizing: boolean
): number {
  const backlog = target - displayed
  if (backlog <= 0) return target
  const frames = clamp(dtMs, 4, 48) / FRAME_MS

  if (finalizing) {
    if (backlog <= 6) return target
    const catchup = backlog * (1 - Math.pow(1 - 0.34, frames))
    const minFinalStep = Math.max(3, Math.ceil(frames * 3.5))
    return Math.min(target, displayed + Math.max(minFinalStep, Math.round(catchup)))
  }

  const base = frames * 1.05
  const catchup = backlog * (1 - Math.pow(1 - 0.16, frames))
  const step = Math.max(1, Math.round(Math.max(base, catchup)))
  return Math.min(target, displayed + step)
}

/**
 * Keeps revealed slices on safe UTF-16 grapheme and short ASCII word boundaries
 * so emoji pairs never split and short English words do not wrap mid-word.
 */
export function alignStreamBoundary(text: string, current: number, candidate: number): number {
  if (candidate <= current) return Math.min(current, text.length)
  if (candidate >= text.length) return text.length

  let idx = candidate
  const prevCode = text.charCodeAt(idx - 1)
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && idx < text.length) {
    idx += 1
  }

  if (idx < text.length && /[A-Za-z0-9_]/.test(text[idx - 1]!) && /[A-Za-z0-9_]/.test(text[idx]!)) {
    let look = idx
    while (look < text.length && look - idx < 5 && /[A-Za-z0-9_]/.test(text[look]!)) {
      look += 1
    }
    if (look < text.length && !/[A-Za-z0-9_]/.test(text[look]!)) {
      return look
    }
  }

  return Math.min(idx, text.length)
}

const INTELLIGENT_UI_FENCE_LANG_RE = /^(?:iui(?:-html)?|intelligent-ui(?:-html)?)(?:\s|$)/i

/**
 * Fast-forwards revealed slices across Intelligent UI fenced code blocks (`iui`, `iui-html`,
 * `intelligent-ui`, `intelligent-ui-html`) once the cursor enters an opening fence.
 * This avoids flashing a broken regular code block for partial fence headers (e.g. ```iui-h),
 * skips 60fps re-parsing of incomplete JSX, and removes catch-up lag before HTML sandboxes close,
 * while preserving smooth character pacing for surrounding prose and ordinary code blocks.
 */
export function fastForwardIntelligentUiFence(
  text: string,
  current: number,
  candidate: number
): number {
  if (candidate <= current) return Math.min(current, text.length)
  if (candidate >= text.length) return text.length

  let offset = 0
  let fence: string | undefined
  let fenceIsIui = false
  let fenceStart = -1

  while (offset < text.length) {
    const nl = text.indexOf('\n', offset)
    const lineEnd = nl === -1 ? text.length : nl
    const nextOffset = nl === -1 ? text.length : nl + 1
    const line = text.slice(offset, lineEnd).replace(/\r$/, '')

    if (fence) {
      if (closesCodeFence(line, fence)) {
        if (fenceIsIui && candidate > fenceStart && candidate < nextOffset) {
          return nextOffset
        }
        fence = undefined
        fenceIsIui = false
        fenceStart = -1
      }
    } else {
      const opened = codeFence(line)
      if (opened) {
        fence = opened[1]
        const info = opened[2]?.trim() ?? ''
        fenceIsIui = INTELLIGENT_UI_FENCE_LANG_RE.test(info)
        fenceStart = offset
      }
    }

    if (!fenceIsIui && nextOffset >= candidate) {
      return candidate
    }
    offset = nextOffset
  }

  if (fence && fenceIsIui && candidate > fenceStart) {
    return text.length
  }

  return candidate
}

export function resolveNextStreamLength(
  text: string,
  current: number,
  candidate: number,
  fastForwardIui: boolean
): number {
  const aligned = alignStreamBoundary(text, current, candidate)
  return fastForwardIui ? fastForwardIntelligentUiFence(text, current, aligned) : aligned
}

export interface SmoothStreamDriverInput {
  text: string
  streaming: boolean
  fastForwardIui: boolean
  reduced: boolean
}

export interface SmoothStreamDriver {
  update: (input: SmoothStreamDriverInput) => number
  stop: () => void
  getDisplayedLength: () => number
  isScheduled: () => boolean
}

/**
 * Persistent frame-loop controller for smooth streaming text reveal.
 * Keeps a single RAF handle and continuous frame timestamps across rapid SSE bursts
 * instead of cancelling/restarting RAF on every incoming chunk.
 */
export function createSmoothStreamDriver(options: {
  initialText: string
  initialLength: number
  scheduleFrame: (cb: (ts: number) => void) => number
  cancelFrame: (id: number) => void
  onLengthChange: (nextLength: number) => void
}): SmoothStreamDriver {
  let displayedLength = Math.min(Math.max(0, options.initialLength), options.initialText.length)
  let targetText = options.initialText
  let prevText = options.initialText
  let streaming = false
  let fastForwardIui = false
  let rafId: number | null = null
  let lastTs = 0

  const stop = () => {
    if (rafId !== null) {
      options.cancelFrame(rafId)
      rafId = null
    }
    lastTs = 0
  }

  const tick = (ts: number) => {
    rafId = null
    if (displayedLength >= targetText.length) {
      lastTs = 0
      return
    }

    const dt = lastTs ? ts - lastTs : FRAME_MS
    lastTs = ts
    const candidate = stepSmoothStreamLength(displayedLength, targetText.length, dt, !streaming)
    const next = resolveNextStreamLength(targetText, displayedLength, candidate, fastForwardIui)

    if (next !== displayedLength) {
      displayedLength = next
      options.onLengthChange(next)
    }

    if (displayedLength < targetText.length) {
      rafId = options.scheduleFrame(tick)
    } else {
      lastTs = 0
    }
  }

  const update = (input: SmoothStreamDriverInput): number => {
    const isReset =
      input.reduced ||
      input.text.length < displayedLength ||
      !input.text.startsWith(prevText.slice(0, displayedLength))

    targetText = input.text
    prevText = input.text
    streaming = input.streaming
    fastForwardIui = input.fastForwardIui

    if (isReset) {
      stop()
      if (displayedLength !== input.text.length) {
        displayedLength = input.text.length
        options.onLengthChange(displayedLength)
      }
      return displayedLength
    }

    if (displayedLength < targetText.length) {
      if (rafId === null) {
        lastTs = 0
        rafId = options.scheduleFrame(tick)
      }
    } else if (!streaming) {
      stop()
    }

    return displayedLength
  }

  return {
    update,
    stop,
    getDisplayedLength: () => displayedLength,
    isScheduled: () => rafId !== null
  }
}

export interface RevealViewportStep {
  height: number
  featherPx: number
  settled: boolean
}

/**
 * Smoothly interpolates container height downward and fades out the bottom feather mask
 * when growth pauses or streaming ends. Independent of display refresh rate (60Hz / 120Hz).
 */
export function stepRevealViewport(
  currentHeight: number,
  currentFeather: number,
  targetHeight: number,
  dtMs: number,
  active: boolean,
  growing = active
): RevealViewportStep {
  const frames = clamp(dtMs, 4, 48) / FRAME_MS
  const safeTarget = Math.max(0, targetHeight)

  // If the bubble shrinks (e.g. layout reflow), never leave trailing blank overhang.
  let nextHeight: number
  if (safeTarget <= currentHeight) {
    nextHeight = safeTarget
  } else {
    const hDiff = safeTarget - currentHeight
    const lerpRate = active ? 0.18 : 0.3
    const alpha = 1 - Math.pow(1 - lerpRate, frames)
    nextHeight = hDiff < 0.6 ? safeTarget : currentHeight + hDiff * alpha
  }

  const heightSettled = Math.abs(safeTarget - nextHeight) < 0.6
  if (heightSettled) nextHeight = safeTarget

  let nextFeather: number
  const keepFeather = active && (growing || !heightSettled)
  if (keepFeather) {
    const desiredFeather = nextHeight > 0
      ? Math.min(STREAM_FEATHER_MAX_PX, Math.max(STREAM_FEATHER_MIN_PX, nextHeight * 0.48))
      : 0
    const alpha = 1 - Math.pow(1 - 0.22, frames)
    nextFeather = currentFeather + (desiredFeather - currentFeather) * alpha
  } else {
    nextFeather = currentFeather * Math.pow(0.82, frames)
    if (nextFeather < 0.5) nextFeather = 0
  }

  return {
    height: nextHeight,
    featherPx: nextFeather,
    settled: !active && heightSettled && nextFeather === 0
  }
}

function isInsideUnclosedBlockConstruct(text: string): boolean {
  const lines = text.split('\n')
  let fence: string | undefined
  let inDisplayMath = false
  let inBracketMath = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (fence) {
      if (closesCodeFence(line, fence)) fence = undefined
      continue
    }
    if (inDisplayMath) {
      if (trimmed === '$$') inDisplayMath = false
      continue
    }
    if (inBracketMath) {
      if (trimmed === '\\]') inBracketMath = false
      continue
    }
    const opened = codeFence(line)
    if (opened) {
      fence = opened[1]
      continue
    }
    if (trimmed === '$$') {
      inDisplayMath = true
      continue
    }
    if (trimmed === '\\[') {
      inBracketMath = true
    }
  }

  return Boolean(fence || inDisplayMath || inBracketMath)
}

function stabilizeTrailingLine(line: string): string {
  if (!line || /^\s*(?:MEDIA:|```|~~~|\$\$|\\\[)/i.test(line)) return line

  // Walk inline backtick spans first so we never touch markdown delimiters inside code.
  let openTickLen = 0
  let openTickPos = -1
  let i = 0
  const codeRanges: Array<[number, number]> = []

  while (i < line.length) {
    if (line[i] === '\\' && openTickLen === 0) {
      i += 2
      continue
    }
    if (line[i] === '`') {
      let run = 1
      while (line[i + run] === '`') run += 1
      if (openTickLen === 0) {
        openTickLen = run
        openTickPos = i
      } else if (run === openTickLen) {
        codeRanges.push([openTickPos, i + run])
        openTickLen = 0
        openTickPos = -1
      }
      i += run
      continue
    }
    i += 1
  }

  if (openTickLen > 0 && openTickPos >= 0) {
    const afterTick = line.slice(openTickPos + openTickLen)
    // Trailing bare backtick(s) with no content yet: hide until code text starts.
    if (!afterTick.length) {
      return line.slice(0, openTickPos)
    }
    return line + '`'.repeat(openTickLen)
  }

  const inCode = (pos: number) => codeRanges.some(([start, end]) => pos >= start && pos < end)

  // Stabilize an unclosed trailing markdown link like `[Title](https://...` (not images `![...`).
  const partialLinkMatch = /(?<!!)\[([^\]\n]+)\]\([^)\n]*$/.exec(line)
  if (partialLinkMatch && !inCode(partialLinkMatch.index)) {
    return line.slice(0, partialLinkMatch.index) + partialLinkMatch[1]!
  }

  // Count unmatched `**` outside code spans (skipping `***` and escaped `\*`).
  const boldOffsets: number[] = []
  let pos = 0
  while (pos < line.length) {
    if (line[pos] === '\\') {
      pos += 2
      continue
    }
    if (!inCode(pos) && line[pos] === '*') {
      let run = 1
      while (line[pos + run] === '*') run += 1
      if (run === 2) {
        boldOffsets.push(pos)
      }
      pos += run
      continue
    }
    pos += 1
  }

  if (boldOffsets.length % 2 === 1) {
    const lastBold = boldOffsets[boldOffsets.length - 1]!
    const afterBold = line.slice(lastBold + 2)
    if (!afterBold.trim()) {
      return line.slice(0, lastBold)
    }
    return line + '**'
  }

  // Hide a lone trailing `*` right after whitespace or punctuation (first char of an incoming `**`).
  if (/(?:^|[\s([{"'“‘（【，。：；、])\*$/.test(line) && !inCode(line.length - 1)) {
    return line.slice(0, -1)
  }

  return line
}

/**
 * Lightly stabilizes transient unclosed inline syntax on the active trailing line
 * while streaming so raw markers like `**` or partial URLs do not flash.
 * Never mutates store text, code fences, or display math blocks.
 */
export function stabilizeStreamingMarkdown(text: string): string {
  if (!text || isInsideUnclosedBlockConstruct(text)) return text
  const lastNewline = text.lastIndexOf('\n')
  if (lastNewline < 0) return stabilizeTrailingLine(text)
  const head = text.slice(0, lastNewline + 1)
  const tail = text.slice(lastNewline + 1)
  const stabilized = stabilizeTrailingLine(tail)
  return stabilized === tail ? text : head + stabilized
}
