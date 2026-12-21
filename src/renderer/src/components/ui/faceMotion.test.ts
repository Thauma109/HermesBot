import { expect, it } from 'vitest'
import { BOT_SHAPES, drawBody } from './faceShell'
import { thoughtPose } from './faceThought'

it('gives every spinning silhouette depth at both profiles and a solid back', () => {
  for (const shape of BOT_SHAPES) {
    for (const angle of [Math.PI / 2, Math.PI, 3 * Math.PI / 2]) {
      let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
      const vertex = (x: number, y: number) => {
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
      }
      const noop = () => {}
      const ctx = {
        beginPath: noop, closePath: noop, moveTo: vertex, lineTo: vertex, fill: noop, clip: noop
      } as unknown as CanvasRenderingContext2D
      drawBody(ctx, shape, '#000000', angle, 0, 1)
      expect(right - left, shape).toBeGreaterThan(50)
      expect(bottom - top, shape).toBeGreaterThan(50)
      expect(Math.max(right, -left, -top, bottom), shape).toBeLessThan(50)
    }
  }
})

it('mixes steady looks with wide glances and nods, without snapping between phrases', () => {
  const frames = Array.from({ length: 1001 }, (_, i) => thoughtPose(i / 60))
  const yaw = frames.map(p => p.yaw)
  expect(Math.max(...yaw) - Math.min(...yaw)).toBeGreaterThan(0.65)
  expect(frames.some(p => p.pitch > 0 && p.lift < 0)).toBe(true)
  expect(frames.some(p => p.pitch < -0.2 && p.lift > 2)).toBe(true)
  const steps = yaw.slice(1).map((x, i) => Math.abs(x - yaw[i]))
  expect(steps.filter(step => step === 0).length).toBeGreaterThan(200)
  expect(Math.max(...steps)).toBeLessThan(0.08)
})
