import { expect, it, vi } from 'vitest'
import { createChatDownloads } from './chatDownloads'

it('retains an attachment download while its row is unmounted and keeps other messages and sessions separate', async () => {
  const transcript = createChatDownloads()
  const file = 'uploads/report.zip'
  const message = 'message-1'
  let finish!: (saved: boolean) => void
  const save = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))

  const unmount = transcript.subscribe(vi.fn())
  const saving = transcript.download(message, file, save)
  expect(transcript.snapshot(message).get(file)).toMatchObject({ busy: true })
  unmount()

  const remounted = vi.fn()
  const cleanup = transcript.subscribe(remounted)
  await transcript.download(message, file, save)
  expect(save).toHaveBeenCalledTimes(1)
  expect(transcript.snapshot(message).get(file)).toMatchObject({ busy: true })
  finish(true)
  await saving
  expect(remounted).toHaveBeenCalledTimes(1)
  expect(transcript.snapshot(message).get(file)).toEqual({ downloaded: true })
  expect(transcript.snapshot('message-2').has(file)).toBe(false)
  expect(createChatDownloads().snapshot(message).has(file)).toBe(false)
  cleanup()
})
