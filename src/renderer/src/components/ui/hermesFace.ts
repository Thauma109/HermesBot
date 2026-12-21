import { thoughtPose } from './faceThought'
import { BOT_SHAPES, drawBody, type BotShape } from './faceShell'

export { BOT_SHAPES, type BotShape }

const finishes = {
  black: '#000000',
  brown: '#bd8858',
  red: '#fb515e',
  orange: '#ff863e',
  yellow: '#ffc439',
  green: '#3ac888',
  cyan: '#29c8ce',
  blue: '#5292ff',
  violet: '#9c77ff',
  magenta: '#fa72b1',
  gray: '#a6afbc'
}

export type BotColorId = keyof typeof finishes
const colorIds = Object.keys(finishes) as BotColorId[]
export const BOT_COLORS = colorIds.map((id) => ({
  id,
  label: id[0].toUpperCase() + id.slice(1),
  light: getBotColorHex(id),
  dark: getBotColorHex(id, true)
}))

export function getBotColorHex(id: BotColorId, dark = false) {
  return id === 'black' ? (dark ? '#ffffff' : '#000000') : finishes[id]
}

function offset(seed: string) {
  let h = 0
  for (const ch of seed) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0
  return h
}

export function resolveBotShape(seed: string, shape?: string | null) {
  return BOT_SHAPES.find((item) => item === shape) ?? BOT_SHAPES[offset(seed) % BOT_SHAPES.length]
}

export function resolveBotColor(seed: string, color?: string | null) {
  return colorIds.find((id) => id === color) ?? colorIds[offset(seed) % colorIds.length]
}

function signedUnit(n: number) {
  return Number.isFinite(n) ? Math.max(-1, Math.min(n, 1)) : 0
}

export function computeGazeFromRect(
  rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  point: { x: number; y: number },
  span = 0.5
): [number, number] {
  return [
    signedUnit(((point.x - rect.left) / rect.width - 0.5) / span),
    signedUnit(((point.y - rect.top) / rect.height - 0.5) / span)
  ]
}

export type FaceState = 'idle' | 'thinking' | 'working' | 'streaming' | 'blocked' | 'happy' | 'sleeping'
export interface FaceOptions {
  shape: BotShape
  color: BotColorId
  state: FaceState
  eyes?: 'black' | 'white'
  static?: boolean
  paused?: boolean
  follow?: boolean
}

function drawEyes(
  ctx: CanvasRenderingContext2D,
  state: FaceState,
  t: number,
  light: boolean,
  yaw: number,
  eyeOffset: number
) {
  const blink = Math.min(1, Math.abs((t % 4.25) - 3.9) * 11)
  const ink = light ? '#ffffff' : '#000000'
  ctx.lineCap = 'round'
  for (const side of [-1, 1]) {
    // The far eye reaches the horizon first. Taper its projected width
    // to zero before removing it, never reflecting a face onto the back.
    const horizon = side * yaw > 0 ? 1.02 : Math.PI / 2
    if (Math.abs(yaw) >= horizon) continue
    const width = smooth((horizon - Math.abs(yaw)) / 0.36)
    ctx.save()
    const x = side * 11.5
    let height = 9.6
    if (state === 'working') height = 6.8
    if (state === 'blocked') height = 11
    if (state === 'streaming') height = 8.3 + 2.6 * Math.sin(t * 9 + side)
    ctx.translate(x, -side * eyeOffset)
    ctx.scale((1 - side * 0.23 * yaw) * width, 1)
    ctx.strokeStyle = ink
    if (state === 'happy' || state === 'sleeping') {
      const d = state === 'sleeping' ? -1 : 1
      ctx.lineWidth = 4.6
      ctx.beginPath()
      ctx.moveTo(-4.5, 2 * d)
      ctx.quadraticCurveTo(0, -5 * d, 4.5, 2 * d)
      ctx.stroke()
    } else {
      const h = 1.5 + (height - 1.5) * blink
      ctx.beginPath()
      ctx.roundRect(-4.5, -h, 9, 2 * h, 4.5)
      ctx.fillStyle = ink
      ctx.fill()
    }
    ctx.restore()
  }
}

// Use a shallower face plane at valleys, so even a diagonal gaze stays inside the body.
const eyeDepth: Partial<Record<BotShape, number>> = {
  cat: 22,
  rabbit: 15,
  bear: 22,
  frog: 15,
  fox: 17,
  bat: 10,
  capsule: 23,
  bean: 23,
  blob: 23,
  ghost: 23,
  jelly: 22,
  mushroom: 16,
  bell: 20,
  toast: 22,
  crown: 13,
  tulip: 17,
  bow: 14,
  sun: 22,
  comet: 20,
  arch: 24,
  egg: 23,
  pebble: 23,
  sparkle: 13,
  star: 16,
  cloud: 14,
  teardrop: 16,
  leaf: 18,
  flower: 20,
  clover: 20,
  wedge: 19,
  shield: 20,
  gem: 21,
  heart: 20,
  house: 23,
  crystal: 23
}

const TWO_PI = Math.PI * 2

export interface FaceMotion {
  spin: number
  spinWeight: number
  compression: number
}

const restMotion: FaceMotion = { spin: 0, spinWeight: 0, compression: 0 }

export function drawFace(
  ctx: CanvasRenderingContext2D,
  options: FaceOptions,
  time: number,
  x: number,
  y: number,
  motion: FaceMotion | number = restMotion
) {
  const { state, color, shape } = options
  const thought = state === 'thinking' ? thoughtPose(time) : undefined
  const { spin, spinWeight, compression } = typeof motion === 'number' ? restMotion : motion
  // Bring the rotation axis upright for the airborne silhouette. The
  // current pointer keeps updating, and smoothly blends back on landing.
  const tracking = 1 - spinWeight
  const lookYaw = thought ? boundedLook(x, thought.yaw, 0.52, -0.65, 0.65) : x * 0.52
  const lookPitch = thought
    ? boundedLook(y, thought.pitch, 0.41, -0.58, 0.41)
    : y * 0.41 + (state === 'sleeping' ? 0.17 : 0)
  const yaw = spin + lookYaw * tracking
  const pitch = lookPitch * tracking
  const sway =
    thought?.tilt ??
    (state === 'happy' ? 0.12 * Math.sin(time * 5) : state === 'working' ? 0.06 * Math.sin(time * 8) : 0)
  const lift =
    thought?.lift ?? (state === 'blocked' ? Math.abs(Math.sin(time * 2)) * 3 : 1.2 * Math.sin(time * 2.4))
  ctx.save()
  ctx.setTransform(ctx.canvas.width / 100, 0, 0, ctx.canvas.height / 100, 0, 0)
  ctx.clearRect(0, 0, 100, 100)
  ctx.translate(50, 50 - lift * tracking + 3.6 * compression)
  ctx.rotate((sway + (state === 'blocked' ? 0.17 : 0)) * tracking)
  ctx.scale(0.98 + 0.014 * compression, 0.98 - 0.1 * compression)
  // Leave clearance for ear tips and the trailing tip when tilted.
  if (shape === 'cat' || shape === 'rabbit' || shape === 'comet') ctx.scale(0.94, 0.94)
  // Preserve a user's explicit black eyes even on a neutral body.
  const paint = color === 'black' && options.eyes === 'black' ? '#818181' : finishes[color]
  drawBody(ctx, shape, paint, yaw, pitch, spinWeight)
  const wrappedYaw = ((yaw % TWO_PI) + TWO_PI) % TWO_PI
  if (Math.cos(wrappedYaw) > 0) {
    const angle = wrappedYaw > Math.PI ? wrappedYaw - TWO_PI : wrappedYaw
    const depth = eyeDepth[shape] ?? 28
    const side = smooth((Math.abs(angle) - 0.65) / 0.9)
    const radius = depth + (26 - depth) * side
    ctx.translate(radius * Math.sin(angle), 1 + radius * Math.cos(angle) * Math.sin(pitch))
    ctx.rotate(-Math.sin(angle) * Math.sin(pitch))
    const scale = depth < 20 ? 0.86 : 1
    ctx.scale(Math.cos(angle) * scale, Math.cos(pitch) * scale)
    const white = options.eyes ? options.eyes === 'white' : color === 'black'
    drawEyes(ctx, state, time, white, angle, (thought?.eyeOffset ?? 0) * tracking)
  }
  ctx.restore()
}

type FlightPhase = 'idle' | 'climb' | 'descend' | 'land'

const MAX_HEIGHT = 46
const SINGLE_HEIGHT = 16
const SINGLE_CLIMB_S = 0.26
const BOOST_GRACE_S = 0.38
const BASE_OMEGA = 11.5
const MAX_OMEGA = 22
const OMEGA_STEP = 1.6
const OMEGA_TAU = 0.08
const ALT_TAU = 0.16
const LANDING_S = 0.135
const COMPRESSION_RELEASE_S = 0.055
const SPIN_BLEND_RAD = 1.35
const MIN_LAND_SPIN = 1.4
const MAX_DT = 0.05

// Reserve room for the pose before applying the pointer's contribution.
function boundedLook(gaze: number, pose: number, range: number, low: number, high: number) {
  const base = Math.min(high, Math.max(low, pose))
  const target = base + gaze * Math.min(range, gaze > 0 ? high - base : base - low)
  return Math.max(low, Math.min(high, target))
}

function smooth(value: number) {
  const t = Math.min(1, Math.max(0, value))
  return t * t * (3 - 2 * t)
}

export function mount(canvas: HTMLCanvasElement, initial: FaceOptions) {
  const ctx = canvas.getContext('2d')
  const options = { ...initial }
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const restX = 0.52,
    restY = -0.14
  let x = restX,
    y = restY,
    goalX = x,
    goalY = y
  let frame = 0,
    last = 0,
    started = performance.now(),
    height = 0
  let phase: FlightPhase = 'idle',
    pokes = 0,
    climbElapsed = 0,
    sinceLastPoke = 0,
    altitude = 0,
    targetHeight = 0,
    spin = 0,
    omega = 0,
    targetOmega = 0,
    weightPhase = 0,
    spinWeight = 0,
    compression = 0,
    descendElapsed = 0,
    descendDuration = 0,
    descendStartAlt = 0,
    descendStartSpin = 0,
    descendStartOmega = 0,
    targetSpin = 0,
    landElapsed = 0
  let visible = true,
    disposed = false,
    following = false
  function cancel() {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
  }
  function setHeight(next: number) {
    const clamped = Number.isFinite(next) ? Math.max(0, Math.min(MAX_HEIGHT, next)) : 0
    const rounded = clamped < 0.01 ? 0 : Math.round(clamped * 100) / 100
    if (height === rounded) return
    height = rounded
    canvas.style.translate = rounded ? `0 -${rounded}%` : ''
  }
  function stopFlight() {
    phase = 'idle'
    pokes = 0
    climbElapsed = 0
    sinceLastPoke = 0
    altitude = 0
    targetHeight = 0
    spin = 0
    omega = 0
    targetOmega = 0
    weightPhase = 0
    spinWeight = 0
    compression = 0
    descendElapsed = 0
    descendDuration = 0
    descendStartAlt = 0
    descendStartSpin = 0
    descendStartOmega = 0
    targetSpin = 0
    landElapsed = 0
    setHeight(0)
  }
  function beginDescent() {
    phase = 'descend'
    descendElapsed = 0
    descendStartAlt = altitude
    descendStartSpin = spin
    descendStartOmega = Math.max(0, omega)
    const baseDuration = 0.28 + 0.34 * Math.min(1, Math.max(0, (altitude - 12) / (MAX_HEIGHT - 12)))
    // Ensure m = omega0 * T / delta <= 2.85 < 3 (monotonic Hermite) and enough angle to ease spinWeight to 0.
    const minSpin = Math.max(MIN_LAND_SPIN, (descendStartOmega * baseDuration) / 2.75)
    const turns = Math.max(1, Math.ceil((descendStartSpin + minSpin) / TWO_PI))
    targetSpin = turns * TWO_PI
    const delta = targetSpin - descendStartSpin
    let duration = baseDuration
    if (descendStartOmega > 1e-3) {
      const m = (descendStartOmega * duration) / delta
      if (m < 1.15) {
        duration = Math.min(baseDuration + 0.22, (1.15 * delta) / descendStartOmega)
      }
      duration = Math.min(duration, (2.85 * delta) / descendStartOmega)
    }
    descendDuration = Math.max(0.18, duration)
  }
  function releaseCompression(dt: number) {
    if (compression > 0) compression = Math.max(0, compression - dt / COMPRESSION_RELEASE_S)
  }
  function advanceLand(dt: number) {
    if (dt <= 0) return
    landElapsed += dt
    if (landElapsed >= LANDING_S) {
      stopFlight()
      return
    }
    const peak = LANDING_S * 0.32
    compression =
      0.75 *
      (landElapsed < peak
        ? smooth(landElapsed / peak)
        : smooth((LANDING_S - landElapsed) / (LANDING_S - peak)))
  }
  function advanceDescend(dt: number) {
    if (dt <= 0) return
    const prevSpin = spin
    const prevElapsed = descendElapsed
    const step = Math.min(dt, Math.max(0, descendDuration - prevElapsed))
    const overflow = dt - step
    descendElapsed = prevElapsed + step
    releaseCompression(step)
    const u = Math.min(1, descendElapsed / descendDuration)
    const delta = targetSpin - descendStartSpin
    const m = (descendStartOmega * descendDuration) / delta
    const p = ((m - 2) * u + (3 - 2 * m)) * u * u + m * u
    const dp = (1 - u) * (m + (6 - 3 * m) * u)
    spin = descendStartSpin + delta * p
    omega = (delta / descendDuration) * dp
    altitude = descendStartAlt * Math.cos((Math.PI / 2) * u)
    const rem = Math.max(0, targetSpin - spin)
    const exitPhase = Math.min(1, rem / SPIN_BLEND_RAD)
    weightPhase = Math.min(exitPhase, weightPhase + Math.max(0, spin - prevSpin) / SPIN_BLEND_RAD)
    spinWeight = smooth(weightPhase)
    if (descendElapsed >= descendDuration - 1e-9) {
      spin = targetSpin
      omega = 0
      altitude = 0
      weightPhase = 0
      spinWeight = 0
      phase = 'land'
      landElapsed = 0
      compression = 0
      if (overflow > 0) advanceLand(overflow)
    }
  }
  function advanceClimb(dt: number) {
    if (dt <= 0) return
    const prevSpin = spin
    if (pokes === 1) {
      const prevElapsed = climbElapsed
      const step = Math.min(dt, Math.max(0, SINGLE_CLIMB_S - prevElapsed))
      const overflow = dt - step
      climbElapsed = prevElapsed + step
      releaseCompression(step)
      altitude = SINGLE_HEIGHT * Math.sin((Math.PI / 2) * Math.min(1, climbElapsed / SINGLE_CLIMB_S))
      spin += omega * step
      weightPhase = Math.min(1, weightPhase + (spin - prevSpin) / SPIN_BLEND_RAD)
      spinWeight = smooth(weightPhase)
      if (climbElapsed >= SINGLE_CLIMB_S - 1e-9) {
        beginDescent()
        if (overflow > 0) advanceDescend(overflow)
      }
      return
    }
    const prevSince = sinceLastPoke
    const step = Math.min(dt, Math.max(0, BOOST_GRACE_S - prevSince))
    const overflow = dt - step
    sinceLastPoke = prevSince + step
    releaseCompression(step)
    omega += (targetOmega - omega) * (1 - Math.exp(-step / OMEGA_TAU))
    altitude = Math.min(MAX_HEIGHT, altitude + (targetHeight - altitude) * (1 - Math.exp(-step / ALT_TAU)))
    spin += omega * step
    weightPhase = Math.min(1, weightPhase + (spin - prevSpin) / SPIN_BLEND_RAD)
    spinWeight = smooth(weightPhase)
    if (sinceLastPoke >= BOOST_GRACE_S - 1e-9) {
      beginDescent()
      if (overflow > 0) advanceDescend(overflow)
    }
  }
  function stepFlight(dt: number) {
    if (phase === 'climb') advanceClimb(dt)
    else if (phase === 'descend') advanceDescend(dt)
    else if (phase === 'land') advanceLand(dt)
  }
  function render(now: number) {
    frame = 0
    if (!ctx || disposed || !visible || document.hidden) {
      stopFlight()
      return
    }
    const still = options.static || motion.matches
    if (still) stopFlight()
    const active = !still && !options.paused
    const rawMs = now - last
    const gazeMs = Number.isFinite(rawMs) && rawMs > 0 ? rawMs : 0
    const dt = gazeMs > 0 ? Math.min(MAX_DT, gazeMs / 1000) : 0
    const amount = still ? 1 : gazeMs > 0 ? 1 - Math.exp(-gazeMs / 72) : 0
    last = now
    x += (goalX - x) * amount
    y += (goalY - y) * amount
    const settling = Math.abs(goalX - x) + Math.abs(goalY - y) > 0.001
    if (!settling) {
      x = goalX
      y = goalY
    }
    if (!still && phase !== 'idle') stepFlight(dt)
    const flying = phase !== 'idle'
    setHeight(altitude)
    drawFace(ctx, options, active ? (now - started) / 1000 : 0, x, y, { spin, spinWeight, compression })
    if (active || settling || flying) schedule()
  }
  function schedule() {
    if (!disposed && visible && !document.hidden && !frame) frame = requestAnimationFrame(render)
  }
  function repaint() {
    cancel()
    render(performance.now())
  }
  function resize() {
    const size = Math.max(1, Math.ceil(canvas.clientWidth * Math.max(2, window.devicePixelRatio || 1)))
    if (canvas.width !== size || canvas.height !== size) canvas.width = canvas.height = size
    repaint()
  }
  function look(a: number, b: number) {
    if (options.static || motion.matches) return
    if (!frame) last = performance.now()
    goalX = signedUnit(a)
    goalY = signedUnit(b)
    schedule()
  }
  function reset() {
    if (!frame) last = performance.now()
    goalX = restX
    goalY = restY
    schedule()
  }
  function pointer(event: PointerEvent) {
    if (event.pointerType !== 'touch' && visible && !motion.matches) {
      const rect = (canvas.parentElement ?? canvas).getBoundingClientRect()
      const point = { x: event.clientX, y: event.clientY }
      look(...computeGazeFromRect(rect, point, 1.3))
    }
  }
  function follow(enabled: boolean) {
    if (enabled === following) return
    following = enabled
    if (following) {
      window.addEventListener('pointermove', pointer)
      document.documentElement.addEventListener('pointerleave', reset)
      window.addEventListener('blur', reset)
    } else {
      window.removeEventListener('pointermove', pointer)
      document.documentElement.removeEventListener('pointerleave', reset)
      window.removeEventListener('blur', reset)
      reset()
    }
  }
  function update(patch: Partial<FaceOptions>) {
    if (
      (patch.shape !== undefined && patch.shape !== options.shape) ||
      (patch.state !== undefined && patch.state !== options.state)
    ) {
      started = performance.now()
    }
    Object.assign(options, patch)
    if (motion.matches || options.static) {
      reset()
      stopFlight()
    }
    follow(Boolean(options.follow && !options.static && !motion.matches))
    repaint()
  }
  const onMotion = () => update({})
  const onSize = new ResizeObserver(resize)
  const onVisibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    repaint()
  })
  onSize.observe(canvas)
  onVisibility.observe(canvas.parentElement ?? canvas)
  motion.addEventListener('change', onMotion)
  document.addEventListener('visibilitychange', repaint)
  resize()
  follow(Boolean(options.follow && !options.static && !motion.matches))
  return {
    update,
    look,
    reset,
    poke() {
      if (options.static || motion.matches || document.hidden || !visible || disposed) return
      const now = performance.now()
      if (!frame) last = now
      if (phase === 'idle' || phase === 'land') {
        const fromLand = phase === 'land'
        phase = 'climb'
        pokes = 1
        climbElapsed = 0
        sinceLastPoke = 0
        altitude = 0
        targetHeight = SINGLE_HEIGHT
        spin = 0
        omega = BASE_OMEGA
        targetOmega = BASE_OMEGA
        weightPhase = 0
        spinWeight = 0
        if (!fromLand) compression = 0
        schedule()
        return
      }
      if (phase === 'descend') {
        const remaining = MAX_HEIGHT - altitude
        targetHeight = Math.max(
          SINGLE_HEIGHT,
          Math.min(MAX_HEIGHT, altitude + Math.max(2.5, remaining * 0.28))
        )
        targetOmega = Math.min(MAX_OMEGA, Math.max(BASE_OMEGA, omega) + OMEGA_STEP)
        phase = 'climb'
      } else {
        const remaining = MAX_HEIGHT - targetHeight
        targetHeight = Math.min(MAX_HEIGHT, targetHeight + Math.max(2.5, remaining * 0.28))
        targetOmega = Math.min(MAX_OMEGA, targetOmega + OMEGA_STEP)
      }
      pokes = Math.max(2, pokes + 1)
      sinceLastPoke = 0
      schedule()
    },
    destroy() {
      disposed = true
      stopFlight()
      cancel()
      onSize.disconnect()
      onVisibility.disconnect()
      motion.removeEventListener('change', onMotion)
      document.removeEventListener('visibilitychange', repaint)
      follow(false)
    }
  }
}
