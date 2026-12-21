// Seconds, gaze, roll, lift and eye height offset. Repeated poses create
// short holds between glances, a double take and a nod.
const poses = [
  [0,     0,     0,     0,    0,    0],
  [0.38, -0.32, -0.24, -0.08, 1.7,  1.6],
  [1.05, -0.32, -0.24, -0.08, 1.7,  1.6],
  [1.33,  0.38, -0.18,  0.05, 2.3, -1.5],
  [1.73,  0.38, -0.18,  0.05, 2.3, -1.5],
  [2.05,  0.08,  0.08,  0,   -1.2,  0],
  [2.32,  0.06, -0.06,  0,    1,    0],
  [2.88,  0.06, -0.06,  0,    1,    0],
  [3.36,  0.26, -0.28,  0.09, 2.5, -1.8],
  [4.22,  0.26, -0.28,  0.09, 2.5, -1.8],
  [4.5,  -0.12, -0.13, -0.02, 0.3,  0.3],
  [4.78,  0.19, -0.16,  0.04, 0.8, -0.8],
  [5.32, -0.38,  0.08, -0.09, -1,   1.7],
  [5.97, -0.38,  0.08, -0.09, -1,   1.7],
  [6.26, -0.17, -0.22, -0.04, 2,    0.7],
  [6.96, -0.17, -0.22, -0.04, 2,    0.7],
  [7.41,  0,     0,     0,    0,    0],
  [7.85,  0,     0,     0,    0,    0]
] as const

export function thoughtPose(seconds: number) {
  const duration = poses[poses.length - 1][0]
  // Mirror every other phrase so the next glance starts on the other side.
  const side = Math.floor(seconds / duration) % 2 ? -1 : 1
  const t = seconds % duration
  let i = 1
  while (i < poses.length - 1 && t > poses[i][0]) i++
  const a = poses[i - 1], b = poses[i]
  const u = (t - a[0]) / (b[0] - a[0])
  const mix = u * u * (3 - 2 * u)
  const value = (key: 1 | 2 | 3 | 4 | 5) => a[key] + mix * (b[key] - a[key])
  return {
    yaw: side * value(1),
    pitch: value(2),
    tilt: side * value(3),
    lift: value(4),
    eyeOffset: side * value(5)
  }
}
