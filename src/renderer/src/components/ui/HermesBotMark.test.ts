import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { BotAvatar } from './Avatar'

const render = (props: Partial<ComponentProps<typeof BotAvatar>>) =>
  renderToStaticMarkup(createElement(BotAvatar, { seed: 'face-test', platformId: 'hermes', ...props }))

it('keeps a personal image separate from dashboard face selection', () => {
  const avatar = 'data:image/png;base64,AAAA'
  const photo = render({ avatar })
  expect(photo).toContain('<img')
  expect(photo).toContain(avatar)
  expect(photo).not.toContain('<canvas')
  const hermesFace = { profile: 'test', group: '', title: '', shape: 'round', color: '#00ff00', animated: true }
  const cloud = render({ avatar, hermesFace })
  expect(cloud).not.toContain('<img')
  expect(cloud).toContain('data-shape="blob"')
  expect(cloud).toContain('data-color="green"')
  const custom = render({ hermesFace, avatarShape: 'heart', avatarColor: 'blue', avatarEyeColor: 'white' })
  expect(custom).toContain('data-eye="white"')
  expect(custom).toContain('data-shape="heart"')
  expect(custom).toContain('data-color="blue"')
})

it.each([
  ['idle', 'idle'], ['thinking', 'thinking'], ['tool', 'working'],
  ['responding', 'streaming'], ['waiting', 'blocked'], ['still', 'idle']
] as const)('maps %s to %s without replacing the status dot', (hermesMotion, state) => {
  const mark = render({ hermesMotion, status: 'busy', size: 'xs' })
  expect(mark).toContain('<canvas')
  expect(mark).toContain('class="hermes-face"')
  expect(mark).toContain('width:24px;height:24px')
  expect(mark).toContain(`data-state="${state}"`)
  expect(mark).toContain('data-status-dot="busy"')
})

it.each(['offline', 'error', 'unconfirmed'] as const)('stops ongoing work on %s', status => {
  const mark = render({ status, isWorking: true })
  expect(mark).toContain('data-state="idle"')
  expect(mark).toContain(`data-status-dot="${status}"`)
})
