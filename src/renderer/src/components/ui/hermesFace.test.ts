import { afterEach, expect, it, vi } from 'vitest'
import {
  BOT_COLORS,
  BOT_SHAPES,
  computeGazeFromRect,
  drawFace,
  mount,
  resolveBotColor,
  resolveBotShape
} from './hermesFace'
import * as shell from './faceShell'

function surface() {
  const paint: string[] = []
  const noop = () => {}
  const canvas = { width: 72, height: 72, clientWidth: 36, style: { translate: '' } }
  // Only the drawing primitives used for the silhouette and two eyes are supported.
  const ctx = {
    canvas,
    fillStyle: '',
    strokeStyle: '',
    fill() {
      paint.push(this.fillStyle)
    },
    stroke() {
      paint.push(this.strokeStyle)
    },
    setTransform: noop,
    clearRect: noop,
    save: noop,
    restore: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    beginPath: noop,
    closePath: noop,
    clip: noop,
    moveTo: noop,
    lineTo: noop,
    roundRect: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop
  }
  return {
    paint,
    ctx: ctx as unknown as CanvasRenderingContext2D,
    canvas: Object.assign(canvas, { getContext: () => ctx }) as unknown as HTMLCanvasElement
  }
}

it('draws only one solid body and two solid eyes for every state and palette', () => {
  expect(BOT_COLORS).toHaveLength(11)
  for (const { id, light } of BOT_COLORS) {
    for (const state of [
      'idle',
      'working',
      'thinking',
      'streaming',
      'blocked',
      'happy',
      'sleeping'
    ] as const) {
      const { ctx, paint } = surface()
      drawFace(ctx, { shape: 'cloud', color: id, state }, 0.48, 1, -1, 0)
      const eyes = id === 'black' ? '#ffffff' : '#000000'
      expect(paint).toEqual([light, eyes, eyes])
    }
  }
})

it('keeps all saved silhouettes distinct when looking around and clamps invalid input', () => {
  expect(BOT_SHAPES).toHaveLength(42)
  for (const x of [-0.52, 0, 0.52]) {
    for (const y of [-0.41, 0, 0.41]) {
      const outlines = BOT_SHAPES.map((shape) => shell.silhouette(shape, x, y))
      expect(new Set(outlines.map((points) => JSON.stringify(points))).size).toBe(42)
      expect(outlines.flat(2).every((n) => Number.isFinite(n) && Math.abs(n) < 50)).toBe(true)
    }
  }
  expect(computeGazeFromRect({ width: 0, height: 0, top: 0, left: 0 }, { x: 5, y: 0 })).toEqual([0, 0])
  expect(computeGazeFromRect({ width: 36, height: 36, top: 0, left: 0 }, { x: -90, y: 88 })).toEqual([-1, 1])
  expect(resolveBotShape('a', 'toString')).toBe(resolveBotShape('a'))
  expect(resolveBotColor('a', 'constructor')).toBe(resolveBotColor('a'))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function animationClock() {
  const media = Object.assign(new EventTarget(), { matches: false })
  const doc = Object.assign(new EventTarget(), { hidden: false })
  const callbacks = new Map<number, FrameRequestCallback>()
  let id = 0
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', { matchMedia: () => media })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallback = cb
      }
      observe() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => {
    callbacks.set(++id, f)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (k: number) => callbacks.delete(k))
  let now = 0
  vi.stubGlobal('performance', { now: () => now })
  function advance(ms: number, paint = true) {
    now += ms
    if (!paint) return
    for (const [key, f] of [...callbacks]) {
      callbacks.delete(key)
      f(now)
    }
  }
  return {
    media,
    doc,
    callbacks,
    advance,
    setVisible(isIntersecting: boolean) {
      observerCallback?.([{ isIntersecting }])
    }
  }
}

it('stops the frame loop when static, resting, hidden, reduced or unmounted', () => {
  const { media, doc, callbacks, advance } = animationClock()
  const { canvas, paint } = surface()
  const face = mount(canvas, { shape: 'egg', color: 'green', state: 'idle', static: true })
  face.look(1, 1)
  face.poke()
  expect(callbacks.size).toBe(0)
  face.update({ static: false, paused: true })
  face.look(-1, 1)
  face.look(1, -1)
  expect(callbacks.size).toBe(1)
  for (let n = 1; n <= 50; n++) advance(16)
  expect(paint.length).toBeGreaterThan(6)
  expect(callbacks.size).toBe(0)
  face.update({ state: 'working', paused: false })
  expect(callbacks.size).toBe(1)
  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  expect(callbacks.size).toBe(0)
  doc.hidden = false
  doc.dispatchEvent(new Event('visibilitychange'))
  expect(callbacks.size).toBe(1)
  media.matches = true
  media.dispatchEvent(new Event('change'))
  face.look(1, 1)
  face.poke()
  expect(callbacks.size).toBe(0)
  media.matches = false
  media.dispatchEvent(new Event('change'))
  expect(callbacks.size).toBe(1)
  face.destroy()
  doc.dispatchEvent(new Event('visibilitychange'))
  expect(callbacks.size).toBe(0)
})

it.each(['black', 'white'] as const)(
  'keeps explicit %s eyes solid across every body and expression',
  (eyes) => {
    for (const { id } of BOT_COLORS) {
      for (const state of ['idle', 'happy', 'sleeping', 'streaming'] as const) {
        const { ctx, paint } = surface()
        drawFace(ctx, { shape: 'rabbit', color: id, eyes, state }, 0.3, -1, 1, 0)
        const ink = eyes === 'white' ? '#ffffff' : '#000000'
        expect(paint[0]).not.toBe(ink)
        expect(paint.slice(1)).toEqual([ink, ink])
      }
    }
  }
)

function observePose() {
  const { canvas, ctx } = surface()
  const move = vi.spyOn(ctx, 'translate')
  const scale = vi.spyOn(ctx, 'scale')
  const contour = vi.spyOn(ctx, 'bezierCurveTo')
  const facets = vi.spyOn(ctx, 'lineTo')
  const eyes = vi.spyOn(ctx, 'roundRect')
  const roll = vi.spyOn(ctx, 'rotate')
  ctx.clearRect = () => {
    for (const spy of [move, scale, contour, facets, eyes, roll]) spy.mockClear()
  }
  const face = mount(canvas, { shape: 'bean', color: 'green', state: 'idle', paused: true })
  return {
    face,
    pose() {
      return {
        height: canvas.style.translate,
        origin: move.mock.calls[0],
        scale: scale.mock.calls[0],
        roll: roll.mock.calls[0][0],
        eyeX: move.mock.calls[1]?.[0],
        eyeSides: move.mock.calls.slice(2).map(([x]) => Math.sign(x)),
        contour: [...contour.mock.calls],
        facets: facets.mock.calls.length,
        eyeHeights: eyes.mock.calls.map((args) => args[3])
      }
    }
  }
}

function parseHeight(translate: string) {
  if (!translate) return 0
  const match = /^0 -([\d.]+)%$/.exec(translate)
  expect(match, `unexpected translate "${translate}"`).not.toBeNull()
  return Number(match![1])
}

it.each([-1, 1])('immediately lifts, spins one full turn from gaze %i, cushions landing and settles', (side) => {
  const { advance, callbacks } = animationClock()
  const body = vi.spyOn(shell, 'drawBody')
  const { face, pose } = observePose()
  face.look(side, -1)
  advance(800)
  const initial = pose()
  const startYaw = body.mock.calls.at(-1)![3]
  face.poke()
  const phases: number[] = []
  let previousYaw = startYaw
  let peakHeight = 0
  let sawBackWithFacets = false
  let airborneEndMs = 0
  let sawLandingSquash = false
  for (let ms = 16; ms <= 900; ms += 16) {
    advance(16)
    const frame = pose()
    const yaw = body.mock.calls.at(-1)![3]
    const h = parseHeight(frame.height)
    // Immediate takeoff without a sluggish pre-launch pause.
    if (ms === 16) expect(h).toBeGreaterThan(1)
    if (h > peakHeight) peakHeight = h
    if (h > 0) {
      expect(frame.roll).toBe(0)
      expect(yaw).toBeGreaterThanOrEqual(previousYaw - 1e-6)
      expect(yaw - previousYaw).toBeLessThan(0.35)
      previousYaw = yaw
      const count = frame.eyeHeights.length
      if (count !== phases.at(-1)) phases.push(count)
      if (Math.cos(yaw) < 0) expect(count).toBe(0)
      if (count === 1) {
        expect(frame.eyeSides).toEqual([Math.sin(yaw) > 0 ? -1 : 1])
        expect(frame.eyeX * Math.sin(yaw)).toBeGreaterThan(0)
      }
      if (Math.abs(yaw - Math.PI) < 0.25 && frame.facets > 0) {
        sawBackWithFacets = true
        expect(frame.contour).not.toEqual(initial.contour)
      }
    } else {
      if (!airborneEndMs) {
        airborneEndMs = ms
        expect(yaw - startYaw).toBeCloseTo(2 * Math.PI, 2)
      }
      if (frame.origin[1] > initial.origin[1] + 0.5 && frame.scale[1] < initial.scale[1] - 0.01) {
        sawLandingSquash = true
      }
    }
  }
  expect(peakHeight).toBeGreaterThanOrEqual(15.5)
  expect(peakHeight).toBeLessThanOrEqual(16.1)
  expect(airborneEndMs).toBeGreaterThanOrEqual(540)
  expect(airborneEndMs).toBeLessThanOrEqual(620)
  expect(sawBackWithFacets).toBe(true)
  expect(phases).toEqual([2, 1, 0, 1, 2])
  expect(sawLandingSquash).toBe(true)
  expect(pose()).toEqual(initial)
  expect(pose().height).toBe('')
  expect(callbacks.size).toBe(0)
  face.destroy()
})

it('continuously spins across multiple turns, climbs gradually to the 46% cap, and lands facing the latest pointer', () => {
  const { advance, callbacks } = animationClock()
  const body = vi.spyOn(shell, 'drawBody')
  const { face, pose } = observePose()
  const startYaw = body.mock.calls.at(-1)![3]
  let previousYaw = startYaw
  const heightsAtPokes: number[] = []
  let maxHeight = 0
  let frontTurnsSeen = 0
  let inFront = true

  // 12 continuous clicks spaced 150ms apart: never lands mid-combo, gradually rises to 46%.
  for (let click = 0; click < 12; click++) {
    face.poke()
    for (let step = 0; step < 10; step++) {
      advance(15)
      const frame = pose()
      const h = parseHeight(frame.height)
      const yaw = body.mock.calls.at(-1)![3]
      expect(h).toBeGreaterThan(0)
      expect(h).toBeLessThanOrEqual(46)
      expect(yaw).toBeGreaterThanOrEqual(previousYaw - 1e-6)
      previousYaw = yaw
      if (h > maxHeight) maxHeight = h
      if (Math.cos(yaw) < -0.5) {
        expect(frame.eyeHeights).toHaveLength(0)
        inFront = false
      } else if (Math.cos(yaw) > 0.92 && !inFront) {
        // Multi-revolution yaw normalization must keep drawing both eyes on turns 2, 3, ...
        expect(frame.eyeHeights).toHaveLength(2)
        frontTurnsSeen++
        inFront = true
      }
    }
    heightsAtPokes.push(parseHeight(pose().height))
  }

  // Gradual ascent (not teleporting straight to 46 on click 1-2) and capped at <= 46%.
  expect(heightsAtPokes[0]).toBeLessThan(18)
  expect(heightsAtPokes[3]).toBeGreaterThan(heightsAtPokes[0] + 10)
  expect(heightsAtPokes[3]).toBeLessThan(42)
  expect(maxHeight).toBeGreaterThan(43)
  expect(maxHeight).toBeLessThanOrEqual(46)
  expect(previousYaw - startYaw).toBeGreaterThan(4 * Math.PI)
  expect(frontTurnsSeen).toBeGreaterThanOrEqual(2)

  // Extra rapid clicks at the ceiling keep spinning without ever exceeding 46%.
  for (let extra = 0; extra < 6; extra++) {
    face.poke()
    for (let step = 0; step < 5; step++) {
      advance(16)
      const h = parseHeight(pose().height)
      const yaw = body.mock.calls.at(-1)![3]
      expect(h).toBeGreaterThan(42)
      expect(h).toBeLessThanOrEqual(46)
      expect(yaw).toBeGreaterThanOrEqual(previousYaw - 1e-6)
      previousYaw = yaw
    }
  }

  // Move pointer while high in the air, then stop clicking and verify monotonic landing facing latest pointer.
  face.look(-1, 1)
  let settled = false
  let landedYaw = previousYaw
  let sawTouchdown = false
  for (let ms = 0; ms < 1600; ms += 16) {
    advance(16)
    const frame = pose()
    const yaw = body.mock.calls.at(-1)![3]
    if (callbacks.size === 0) {
      settled = true
      break
    }
    const h = parseHeight(frame.height)
    if (h > 0 || !sawTouchdown) {
      expect(yaw).toBeGreaterThanOrEqual(previousYaw - 1e-6)
      previousYaw = yaw
      landedYaw = yaw
      if (h === 0) sawTouchdown = true
    }
  }

  expect(settled).toBe(true)
  expect(sawTouchdown).toBe(true)
  // Ended forward-facing after an integer number of full revolutions plus the latest pointer yaw (-0.52).
  expect(landedYaw).toBeGreaterThan(4 * Math.PI)
  const expectedFinalYaw = -0.52
  expect(Math.cos(landedYaw - expectedFinalYaw)).toBeCloseTo(1, 3)
  expect(Math.sin(landedYaw - expectedFinalYaw)).toBeCloseTo(0, 3)
  expect(pose().height).toBe('')
  expect(pose().eyeHeights).toHaveLength(2)
  expect(pose().eyeX).toBeLessThan(-10)
  expect(callbacks.size).toBe(0)
  face.destroy()
})

it('resumes climbing seamlessly when poked mid-descent without dropping to ground or jumping angle', () => {
  const { advance } = animationClock()
  const body = vi.spyOn(shell, 'drawBody')
  const { face, pose } = observePose()
  // Build up altitude with a few pokes.
  for (let i = 0; i < 4; i++) {
    face.poke()
    for (let step = 0; step < 8; step++) advance(16)
  }
  const peakHeight = parseHeight(pose().height)
  expect(peakHeight).toBeGreaterThan(22)

  // Let grace window expire and descend partway.
  let prevYaw = body.mock.calls.at(-1)![3]
  let currentHeight = peakHeight
  for (let step = 0; step < 45; step++) {
    advance(16)
    const yaw = body.mock.calls.at(-1)![3]
    expect(yaw).toBeGreaterThanOrEqual(prevYaw - 1e-6)
    prevYaw = yaw
    currentHeight = parseHeight(pose().height)
    if (currentHeight < peakHeight - 6) break
  }
  expect(currentHeight).toBeGreaterThan(5)
  expect(currentHeight).toBeLessThan(peakHeight - 5)

  // Poke mid-descent: altitude must not reset to 0, angle must not jump, and it climbs back up.
  const heightBeforePoke = currentHeight
  const yawBeforePoke = prevYaw
  face.poke()
  let minHeightAfterPoke = Infinity
  let maxHeightAfterPoke = 0
  for (let step = 0; step < 18; step++) {
    advance(16)
    const h = parseHeight(pose().height)
    const yaw = body.mock.calls.at(-1)![3]
    expect(h).toBeGreaterThan(0)
    expect(yaw).toBeGreaterThanOrEqual(prevYaw - 1e-6)
    expect(yaw - prevYaw).toBeLessThan(0.45)
    prevYaw = yaw
    if (h < minHeightAfterPoke) minHeightAfterPoke = h
    if (h > maxHeightAfterPoke) maxHeightAfterPoke = h
  }
  expect(minHeightAfterPoke).toBeGreaterThanOrEqual(heightBeforePoke - 0.5)
  expect(maxHeightAfterPoke).toBeGreaterThan(heightBeforePoke + 4)
  expect(prevYaw).toBeGreaterThan(yawBeforePoke + 2)
  face.destroy()
  expect(pose().height).toBe('')
})

it('clamps large frame dt spikes during flight without NaN or exceeding maxHeight', () => {
  const { advance } = animationClock()
  const body = vi.spyOn(shell, 'drawBody')
  const { face, pose } = observePose()
  face.poke()
  advance(16)
  face.poke()
  // Simulate a 10-second background stall / dropped frame.
  advance(10_000)
  const afterSpike = pose()
  const h = parseHeight(afterSpike.height)
  const yaw = body.mock.calls.at(-1)![3]
  expect(Number.isFinite(h)).toBe(true)
  expect(h).toBeGreaterThan(0)
  expect(h).toBeLessThanOrEqual(46)
  expect(Number.isFinite(yaw)).toBe(true)
  expect(yaw).toBeLessThan(2)
  expect(afterSpike.origin.every(Number.isFinite)).toBe(true)
  expect(afterSpike.scale.every(Number.isFinite)).toBe(true)
  face.destroy()
})

it.each(['hidden', 'reduced', 'static', 'invisible'] as const)(
  'cancels an airborne spin and clears translate when %s',
  (mode) => {
    const { media, doc, advance, callbacks, setVisible } = animationClock()
    const { face, pose } = observePose()
    face.poke()
    for (let i = 0; i < 10; i++) advance(16)
    expect(parseHeight(pose().height)).toBeGreaterThan(5)
    face.poke()
    if (mode === 'hidden') {
      doc.hidden = true
      doc.dispatchEvent(new Event('visibilitychange'))
    } else if (mode === 'reduced') {
      media.matches = true
      media.dispatchEvent(new Event('change'))
    } else if (mode === 'invisible') {
      setVisible(false)
    } else {
      face.update({ static: true })
    }
    expect(pose().height).toBe('')
    expect(callbacks.size).toBe(0)
    doc.hidden = media.matches = false
    setVisible(true)
    face.update({ static: false })
    expect(pose().eyeHeights).toEqual([19.2, 19.2])
    expect(callbacks.size).toBe(0)
    face.destroy()
  }
)

it('leaves the working blink clock running across the spin', () => {
  const { advance } = animationClock()
  const { face, pose } = observePose()
  face.update({ state: 'working', paused: false })
  advance(3200)
  face.poke()
  for (let ms = 0; ms < 700; ms += 20) advance(20)
  expect(pose().eyeHeights).toEqual([3, 3])
  for (let ms = 0; ms < 120; ms += 20) advance(20)
  expect(pose().eyeHeights).toEqual([13.6, 13.6])
  face.destroy()
})

it('keeps drawFace monotonic across takeoff and landing even at exact ±0.65 thinking lookYaw bounds', () => {
  const body = vi.spyOn(shell, 'drawBody')
  const { ctx } = surface()
  // time = 1.4 with x = 1 hits +0.65; time = 0.5 with x = -1 hits -0.65.
  for (const { time, x, expectedStart } of [
    { time: 1.4, x: 1, expectedStart: 0.65 },
    { time: 0.5, x: -1, expectedStart: -0.65 }
  ]) {
    body.mockClear()
    const totalSpin = 2 * Math.PI
    const steps = 120
    let prevYaw = -Infinity
    for (let i = 0; i <= steps; i++) {
      const spin = (totalSpin * i) / steps
      const rem = totalSpin - spin
      const wIn = Math.min(1, spin / 1.35)
      const wOut = Math.min(1, rem / 1.35)
      const w = Math.min(wIn, wOut)
      const spinWeight = w * w * (3 - 2 * w)
      drawFace(ctx, { shape: 'egg', color: 'green', state: 'thinking' }, time, x, 0, {
        spin,
        spinWeight,
        compression: 0
      })
      const yaw = body.mock.calls.at(-1)![3]
      if (i === 0) expect(yaw).toBeCloseTo(expectedStart, 6)
      expect(yaw).toBeGreaterThanOrEqual(prevYaw - 1e-6)
      prevYaw = yaw
    }
  }
})

it('releases residual landing compression smoothly when poked at peak landing squash', () => {
  const { advance } = animationClock()
  const { face, pose } = observePose()
  const initial = pose()
  face.poke()
  // Run through the single flight until touchdown, then into peak landing squash (~43ms).
  let touchedDown = false
  for (let ms = 0; ms < 800; ms += 16) {
    advance(16)
    const h = parseHeight(pose().height)
    if (ms > 100 && h === 0) {
      touchedDown = true
      break
    }
  }
  expect(touchedDown).toBe(true)
  advance(16)
  advance(16)
  const squashed = pose()
  expect(squashed.scale[1]).toBeLessThan(initial.scale[1] - 0.05)
  expect(squashed.origin[1]).toBeGreaterThan(initial.origin[1] + 1.8)

  // Poke right at peak squash: must lift immediately without snapping compression to 0 in one frame.
  face.poke()
  advance(16)
  const firstFrame = pose()
  expect(parseHeight(firstFrame.height)).toBeGreaterThan(1)
  expect(firstFrame.scale[1]).toBeGreaterThan(squashed.scale[1])
  expect(firstFrame.scale[1]).toBeLessThan(initial.scale[1] - 0.02)

  // Within ~60ms of climb, residual compression smoothly finishes releasing to 0.
  for (let i = 0; i < 4; i++) advance(16)
  const released = pose()
  expect(released.scale[1]).toBeCloseTo(initial.scale[1], 4)
  expect(released.origin[1]).toBeCloseTo(initial.origin[1], 4)
  face.destroy()
})

it('re-enters climb smoothly without reversal or ground drop when poked near the end of descent (u ≈ 0.95)', () => {
  const { advance } = animationClock()
  const body = vi.spyOn(shell, 'drawBody')
  const { face, pose } = observePose()
  face.look(1, -1)
  advance(800)
  face.poke()

  // Advance until late descent (~93-97% through): low remaining height and spinWeight already easing toward 0.
  let nearEndHeight = 0
  let prevYaw = body.mock.calls.at(-1)![3]
  for (let ms = 0; ms < 700; ms += 16) {
    advance(16)
    const frame = pose()
    const yaw = body.mock.calls.at(-1)![3]
    const h = parseHeight(frame.height)
    expect(yaw).toBeGreaterThanOrEqual(prevYaw - 1e-6)
    prevYaw = yaw
    if (ms > 450 && h > 0 && h < 2.6) {
      nearEndHeight = h
      break
    }
  }
  expect(nearEndHeight).toBeGreaterThan(0)
  expect(nearEndHeight).toBeLessThan(2.6)

  // Poke right before touchdown: spinWeight ramps back up without reversing yaw or dropping to ground.
  const yawAtPoke = prevYaw
  face.poke()
  let maxHeightAfter = 0
  for (let step = 0; step < 20; step++) {
    advance(16)
    const frame = pose()
    const h = parseHeight(frame.height)
    const yaw = body.mock.calls.at(-1)![3]
    expect(h).toBeGreaterThan(0)
    expect(yaw).toBeGreaterThanOrEqual(prevYaw - 1e-6)
    expect(yaw - prevYaw).toBeLessThan(0.4)
    prevYaw = yaw
    if (h > maxHeightAfter) maxHeightAfter = h
  }
  expect(maxHeightAfter).toBeGreaterThan(nearEndHeight + 10)
  expect(prevYaw).toBeGreaterThan(Math.max(yawAtPoke + 2, 2 * Math.PI))
  face.destroy()
})

it('transitions smoothly into continuous climb when poked twice in the first few frames of a single jump', () => {
  const { advance } = animationClock()
  const body = vi.spyOn(shell, 'drawBody')
  const { face, pose } = observePose()
  let prevYaw = body.mock.calls.at(-1)![3]
  const stepAndCheck = () => {
    advance(16)
    const h = parseHeight(pose().height)
    const yaw = body.mock.calls.at(-1)![3]
    expect(h).toBeGreaterThan(0)
    expect(yaw).toBeGreaterThanOrEqual(prevYaw - 1e-6)
    expect(yaw - prevYaw).toBeLessThan(0.4)
    prevYaw = yaw
    return h
  }
  face.poke()
  stepAndCheck()
  stepAndCheck()
  face.poke()
  stepAndCheck()
  stepAndCheck()
  face.poke()

  let maxHeight = 0
  for (let step = 0; step < 22; step++) {
    const h = stepAndCheck()
    if (h > maxHeight) maxHeight = h
  }
  // Climbs continuously above the 16% single-click ceiling without landing first.
  expect(maxHeight).toBeGreaterThan(24)
  face.destroy()
})

it('normalizes yaw accurately for high multi-turn spin >= 100π (front, back, and both profiles)', () => {
  function sample(spin: number) {
    const { ctx } = surface()
    const move = vi.spyOn(ctx, 'translate')
    const eyes = vi.spyOn(ctx, 'roundRect')
    drawFace(ctx, { shape: 'bean', color: 'green', state: 'idle' }, 0, 0, 0, {
      spin,
      spinWeight: 1,
      compression: 0
    })
    return {
      eyeCount: eyes.mock.calls.length,
      eyeX: move.mock.calls[1]?.[0],
      eyeSides: move.mock.calls.slice(2).map(([x]) => Math.sign(x))
    }
  }

  // Front at 100π matches 0.
  const front0 = sample(0)
  const front100 = sample(100 * Math.PI)
  expect(front100.eyeCount).toBe(2)
  expect(front100.eyeX).toBeCloseTo(front0.eyeX!, 5)
  expect(front100.eyeSides).toEqual(front0.eyeSides)

  // Back at 101π draws zero eyes.
  expect(sample(101 * Math.PI).eyeCount).toBe(0)

  // Right profile at 100π + 1.15 matches 1.15.
  const rightBase = sample(1.15)
  const rightHigh = sample(100 * Math.PI + 1.15)
  expect(rightHigh.eyeCount).toBe(1)
  expect(rightHigh.eyeSides).toEqual([-1])
  expect(rightHigh.eyeX).toBeCloseTo(rightBase.eyeX!, 5)

  // Left profile at 102π - 1.15 matches 2π - 1.15.
  const leftBase = sample(2 * Math.PI - 1.15)
  const leftHigh = sample(102 * Math.PI - 1.15)
  expect(leftHigh.eyeCount).toBe(1)
  expect(leftHigh.eyeSides).toEqual([1])
  expect(leftHigh.eyeX).toBeCloseTo(leftBase.eyeX!, 5)
})

it('preserves airborne flight state without regression when update() is immediately followed by poke()', () => {
  const { advance } = animationClock()
  const body = vi.spyOn(shell, 'drawBody')
  const { face, pose } = observePose()
  face.poke()
  for (let i = 0; i < 10; i++) advance(16)
  const heightBefore = parseHeight(pose().height)
  const yawBefore = body.mock.calls.at(-1)![3]
  expect(heightBefore).toBeGreaterThan(10)
  expect(yawBefore).toBeGreaterThan(1.5)

  // Appearance update at the exact same timestamp followed immediately by poke().
  face.update({ color: 'blue', paused: false })
  expect(parseHeight(pose().height)).toBeCloseTo(heightBefore, 2)
  expect(body.mock.calls.at(-1)![3]).toBeCloseTo(yawBefore, 4)

  face.poke()
  let prevYaw = yawBefore
  let maxHeight = heightBefore
  for (let i = 0; i < 12; i++) {
    advance(16)
    const h = parseHeight(pose().height)
    const yaw = body.mock.calls.at(-1)![3]
    expect(h).toBeGreaterThanOrEqual(heightBefore - 0.1)
    expect(yaw).toBeGreaterThanOrEqual(prevYaw - 1e-6)
    prevYaw = yaw
    if (h > maxHeight) maxHeight = h
  }
  expect(maxHeight).toBeGreaterThan(heightBefore + 4)
  face.destroy()
})

it('keeps thinking glances varied and bounded even at the pointer limits', () => {
  const body = vi.spyOn(shell, 'drawBody')
  const { ctx } = surface()
  for (const x of [-1, 0, 1]) {
    for (const y of [-1, 0, 1]) {
      body.mockClear()
      for (let tick = 0; tick < 160; tick++) {
        drawFace(ctx, { shape: 'egg', color: 'green', state: 'thinking' }, tick / 10, x, y, 0)
      }
      const yaw = body.mock.calls.map((args) => args[3])
      const pitch = body.mock.calls.map((args) => args[4])
      expect(Math.max(...yaw)).toBeLessThanOrEqual(0.65)
      expect(Math.min(...yaw)).toBeGreaterThanOrEqual(-0.65)
      expect(Math.max(...pitch)).toBeLessThanOrEqual(0.41)
      expect(Math.min(...pitch)).toBeGreaterThanOrEqual(-0.58)
      expect(Math.max(...yaw) - Math.min(...yaw)).toBeGreaterThan(0.4)
      expect(Math.max(...pitch) - Math.min(...pitch)).toBeGreaterThan(0.2)
    }
  }
})
