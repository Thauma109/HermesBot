import { curveCatmullRomClosed, line } from 'd3-shape'

type Point = [number, number]
const turn = Math.PI * 2

// Cross sections in a 100-unit viewport. Use signed powers to interpolate
// between ellipses and soft rectangles without changing the number of knots.
function oval(w: number, h: number, power = 1, taper = 0): Point[] {
  const signed = (x: number) => Math.sign(x) * Math.abs(x) ** power
  return Array.from({ length: 32 }, (_, i) => {
    const a = (turn * i) / 32
    const y = signed(Math.sin(a))
    return [w * signed(Math.cos(a)) * (1 + taper * y), h * y]
  })
}

function petals(n: number, inner: number, start = -Math.PI / 2): Point[] {
  return Array.from({ length: 2 * n }, (_, i) => {
    const a = start + (i * Math.PI) / n
    const r = i % 2 ? inner : 45
    return [r * Math.cos(a), r * Math.sin(a)]
  })
}

// Right half from crown to chin, mirrored around the vertical axis.
function pair(...points: Point[]): Point[] {
  return points.concat(
    points
      .slice(1, -1)
      .reverse()
      .map(([x, y]) => [-x, y])
  )
}

const contours = {
  blob: oval(43, 39, 0.92, 0.16),
  pebble: oval(45, 33, 0.83, -0.18),
  bean: [
    [-40, -6],
    [-28, -34],
    [-7, -40],
    [19, -31],
    [40, -16],
    [42, 10],
    [29, 34],
    [6, 39],
    [-29, 31],
    [-42, 14]
  ],
  egg: oval(36, 45, 1, 0.2),
  squircle: oval(42, 42, 0.43),
  tablet: oval(45, 33, 0.35),
  capsule: oval(33, 45, 0.7),
  cylinder: pair([0, -43], [29, -38], [36, -30], [36, 29], [29, 37], [0, 42]),
  hex: pair([0, -42], [34, -36], [46, 0], [34, 36], [0, 42]),
  gem: pair([0, -46], [14, -38], [40, -12], [44, 0], [34, 17], [12, 39], [0, 46]),
  crystal: pair([0, -42], [22, -37], [42, -16], [35, 18], [13, 41], [0, 45]),
  wedge: oval(37, 40, 0.62, 0.41),
  shield: pair([0, -43], [39, -29], [36, 15], [18, 36], [0, 46]),
  dome: pair([0, -39], [28, -29], [43, 4], [40, 31], [0, 36]),
  arch: pair([0, -45], [27, -34], [35, -10], [35, 32], [29, 40], [0, 41]),
  cloud: pair([0, -38], [15, -33], [24, -16], [35, -15], [46, -4], [47, 11], [40, 25], [22, 31], [0, 31]),
  teardrop: pair([0, -47], [13, -32], [35, -4], [36, 20], [20, 39], [0, 44]),
  leaf: [
    [-31, -14],
    [-7, -32],
    [33, -37],
    [40, -3],
    [30, 26],
    [4, 40],
    [-23, 36],
    [-38, 16]
  ],
  square: oval(39, 39, 0.23),
  sparkle: petals(4, 26),
  clover: pair([0, -27], [15, -39], [32, -36], [41, -17], [32, 0], [40, 19], [32, 34], [16, 40], [0, 32]),
  flower: petals(7, 35),
  heart: pair([0, -27], [18, -38], [38, -31], [44, -7], [34, 16], [0, 43]),
  house: pair([0, -44], [16, -37], [40, -15], [39, 32], [34, 39], [0, 40]),
  star: petals(5, 30),
  pumpkin: pair([0, -34], [18, -37], [39, -24], [46, 0], [38, 26], [16, 36], [0, 33]),
  cat: pair([0, -27], [16, -25], [33, -42], [37, -18], [42, 8], [32, 28], [0, 36]),
  rabbit: pair([0, -23], [9, -26], [15, -45], [22, -46], [27, -36], [24, -15], [35, 6], [29, 30], [0, 39]),
  bear: pair([0, -31], [14, -29], [26, -39], [40, -36], [43, -23], [35, -12], [40, 8], [30, 29], [0, 37]),
  frog: pair([0, -22], [21, -35], [34, -30], [38, -13], [45, 6], [32, 26], [0, 31]),
  fox: pair([0, -25], [14, -23], [38, -37], [31, -6], [44, 7], [23, 24], [0, 40]),
  bat: pair([0, -25], [22, -17], [44, -26], [44, 4], [34, 29], [21, 26], [0, 38]),
  ghost: pair([0, -40], [25, -31], [36, -10], [37, 34], [26, 40], [15, 31], [0, 41]),
  jelly: pair([0, -37], [28, -27], [41, 0], [40, 21], [32, 35], [21, 28], [11, 39], [0, 30]),
  mushroom: pair([0, -39], [21, -31], [39, -10], [44, 9], [29, 17], [25, 35], [0, 40]),
  bell: pair([0, -45], [8, -36], [25, -25], [33, 3], [43, 25], [19, 31], [0, 40]),
  toast: pair([0, -36], [27, -36], [42, -24], [42, -12], [33, -4], [32, 32], [0, 36]),
  crown: pair([0, -41], [18, -19], [43, -32], [39, 4], [31, 30], [0, 34]),
  tulip: pair([0, -39], [15, -24], [34, -35], [39, -4], [30, 23], [0, 41]),
  bow: pair([0, -22], [32, -35], [43, -27], [43, 27], [32, 35], [0, 22]),
  sun: petals(12, 36),
  comet: [
    [-42, 2],
    [-29, -23],
    [3, -31],
    [41, -38],
    [36, -7],
    [20, 26],
    [-8, 37],
    [-34, 26]
  ]
} satisfies Record<string, Point[]>

export type BotShape = keyof typeof contours
export const BOT_SHAPES = Object.keys(contours) as BotShape[]

// Each knot traces an elliptical meridian around the depth axis. For a
// rotated body, pick the point furthest out along each projected normal.
// This keeps round bodies round and lets narrow tips turn in perspective.
export function silhouette(shape: BotShape, yaw: number, pitch: number): Point[] {
  const c = Math.cos(yaw),
    s = Math.sin(yaw),
    u = Math.sin(pitch),
    v = Math.cos(pitch)
  const ring = contours[shape].map(([x, y]) => [x * c, y * v - x * s * u])
  // Deep notches (e.g. between ears) share a thinner cross-section.
  // A negative support distance would otherwise fold the opposite side over.
  const depthX = 31 * s,
    depthY = 31 * c * u
  return ring.map(([x, y], i) => {
    const a = ring[(i + ring.length - 1) % ring.length]
    const b = ring[(i + 1) % ring.length]
    const nx = b[1] - a[1],
      ny = a[0] - b[0]
    const normal = Math.hypot(nx, ny)
    const support = (nx * x + ny * y) / normal
    const thickness = Math.min(1, Math.max(0, support / 30))
    const angle = Math.atan2((nx * depthX + ny * depthY) * thickness, normal * Math.max(25, support))
    return [
      x * Math.cos(angle) + depthX * thickness * Math.sin(angle),
      y * Math.cos(angle) + depthY * thickness * Math.sin(angle)
    ]
  })
}

// A spinning body needs real thickness even at 90 degrees. Loft the
// contour along elliptical meridians from one pole to the other. Each
// visible triangle contributes to a single nonzero fill, so overlapping
// ears and concave lobes occlude one another without antialiasing seams.
const sections = Array.from({ length: 17 }, (_, i) => {
  const angle = (i / 16 - 0.5) * Math.PI
  return { scale: Math.cos(angle), depth: 29 * Math.sin(angle) }
})

function spinPath(ctx: CanvasRenderingContext2D, shape: BotShape, yaw: number, pitch: number, weight: number) {
  const c = Math.cos(yaw), s = Math.sin(yaw), u = Math.sin(pitch), v = Math.cos(pitch)
  const rest = weight < 1 ? silhouette(shape, yaw, pitch) : null
  const ring = contours[shape].map(([x, y], i): Point => {
    const px = x * c, py = y * v - x * s * u
    if (!rest) return [px, py]
    return [px + (rest[i][0] - px) * (1 - weight), py + (rest[i][1] - py) * (1 - weight)]
  })
  // Sample the same closed spline as the resting pose before projecting it.
  const rim: Point[] = []
  const spline = curveCatmullRomClosed({
    moveTo(x: number, y: number) { rim.push([x, y]) },
    bezierCurveTo(ax: number, ay: number, bx: number, by: number, x: number, y: number) {
      const [ox, oy] = rim[rim.length - 1]
      const steps = ring.length > 20 ? 2 : 5
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, k = 1 - t
        rim.push([
          k ** 3 * ox + 3 * k * k * t * ax + 3 * k * t * t * bx + t ** 3 * x,
          k ** 3 * oy + 3 * k * k * t * ay + 3 * k * t * t * by + t ** 3 * y
        ])
      }
    }
  } as CanvasRenderingContext2D)
  spline.lineStart()
  for (const [x, y] of ring) spline.point(x, y)
  spline.lineEnd()

  function triangle(a: Point, b: Point, d: Point) {
    if ((b[0] - a[0]) * (d[1] - a[1]) <= (b[1] - a[1]) * (d[0] - a[0])) return
    ctx.moveTo(a[0], a[1])
    ctx.lineTo(b[0], b[1])
    ctx.lineTo(d[0], d[1])
    ctx.closePath()
  }
  let prev: Point[] | undefined
  for (const { scale, depth } of sections) {
    const dx = depth * weight * s, dy = depth * weight * c * u
    const next = rim.map(([x, y]): Point => [scale * x + dx, scale * y + dy])
    if (prev) {
      for (let i = 1; i < next.length; i++) {
        triangle(prev[i - 1], prev[i], next[i])
        triangle(prev[i - 1], next[i], next[i - 1])
      }
    }
    prev = next
  }
}

export function drawBody(
  ctx: CanvasRenderingContext2D,
  shape: BotShape,
  paint: string,
  yaw: number,
  pitch: number,
  spinWeight = 0
) {
  ctx.beginPath()
  if (spinWeight > 0) spinPath(ctx, shape, yaw, pitch, spinWeight)
  else line<Point>().curve(curveCatmullRomClosed).context(ctx)(silhouette(shape, yaw, pitch))
  ctx.closePath()
  ctx.fillStyle = paint
  ctx.fill()
  ctx.clip()
}
