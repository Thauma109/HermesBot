import { memo, useLayoutEffect, useRef, type MutableRefObject } from 'react'
import { mount, resolveBotColor, resolveBotShape, type FaceOptions, type FaceState } from './hermesFace'

type Gaze = [number, number] | null
interface HermesBotMarkProps {
  seed: string
  shape?: string
  color?: string
  eyes?: FaceOptions['eyes']
  state?: FaceState
  sizePx: number
  isStatic?: boolean
  isPaused?: boolean
  gaze?: Gaze
  gazeHandlerRef?: MutableRefObject<((next: Gaze) => void) | null>
  followPointer?: boolean
  pokeSignal?: number
}

export const HermesBotMark = memo(function HermesBotMark({
  seed, shape, color, eyes, state = 'idle', sizePx, isStatic = false, isPaused = false,
  followPointer = false, gaze, gazeHandlerRef, pokeSignal = 0
}: HermesBotMarkProps) {
  const surface = useRef<HTMLCanvasElement>(null)
  const engine = useRef<ReturnType<typeof mount> | null>(null)
  const lastPoke = useRef(pokeSignal)
  const body = resolveBotShape(seed, shape)
  const tint = resolveBotColor(seed, color)

  // Start a fresh animation timeline for another bot, but keep it across state changes.
  useLayoutEffect(() => () => {
    engine.current?.destroy()
    engine.current = null
  }, [seed, sizePx, isStatic, followPointer])

  useLayoutEffect(() => {
    const canvas = surface.current
    if (!canvas) return
    const appearance = { shape: body, color: tint, eyes, state, paused: isPaused }
    if (engine.current) {
      engine.current.update(appearance)
    } else {
      engine.current = mount(canvas, { ...appearance, static: isStatic, follow: followPointer })
      lastPoke.current = pokeSignal
    }
  }, [seed, sizePx, isStatic, followPointer, body, tint, eyes, state, isPaused])

  // Row selection and the preview button own clicks. Never poke twice on bubbling.
  useLayoutEffect(() => {
    if (pokeSignal === lastPoke.current) return
    lastPoke.current = pokeSignal
    if (!isStatic && pokeSignal) engine.current?.poke()
  }, [pokeSignal, isStatic])

  useLayoutEffect(() => {
    if (!gazeHandlerRef || isStatic) return
    const handle = (next: Gaze) => next ? engine.current?.look(...next) : engine.current?.reset()
    gazeHandlerRef.current = handle
    return () => {
      if (gazeHandlerRef.current === handle) gazeHandlerRef.current = null
    }
  }, [gazeHandlerRef, isStatic])

  useLayoutEffect(() => {
    if (gaze === undefined || isStatic) return
    if (gaze) engine.current?.look(...gaze)
    else engine.current?.reset()
  }, [gaze, seed, sizePx, isStatic, followPointer])

  return (
    <canvas ref={surface} className="hermes-face" aria-hidden="true"
      data-shape={body} data-color={tint} data-eye={eyes ?? 'auto'} data-state={state}
      width={sizePx} height={sizePx} style={{ width: sizePx, height: sizePx }} />
  )
})
