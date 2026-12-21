import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import type { ChatMessage } from '@/types'
import { ConfigRetry } from './ConfigRetry'

const target = hermesModelTargetKey('acct', 'session')
const other = hermesModelTargetKey('acct', 'other')
const selection = { id: 'new', provider: 'south', preferenceKey: 'south/new' }

beforeEach(() => {
  vi.stubGlobal('React', React)
  usePrefsStore.setState({
    hermesModelPickerEnabled: true, disabledHermesModels: {}, pendingHermesModels: {}, pendingHermesReasoning: {}
  })
})
afterEach(() => vi.unstubAllGlobals())

function tryRetry(setting: 'model' | 'reasoning', action: 'cancel' | 'confirm' | 'retry') {
  const message: ChatMessage = {
    accountId: 'acct', botId: 'b', id: 'failed', role: 'user', delivery: 'failed',
    createdAt: 1, text: 'Original text', hermesRejectedSetting: setting
  }
  const onRetry = vi.fn()
  let renders = 0
  function Driver() {
    const tree = ConfigRetry({ message, botActiveSessionId: 'session', onRetry })
    const [retry, dialog] = tree.props.children
    switch (renders++) {
      case 0:
        expect(dialog.props.open).toBe(false)
        retry.props.onClick()
        break
      case 1: {
        expect(dialog.props.open).toBe(true)
        expect(onRetry).not.toHaveBeenCalled()
        expect(dialog.props.description).toContain(setting === 'model' ? '模型' : '思考深度')
        const [cancel, confirm] = dialog.props.footer.props.children
        if (action === 'confirm') confirm.props.onClick()
        else cancel.props.onClick()
        break
      }
      default:
        expect(dialog.props.open).toBe(false)
    }
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  expect(renders).toBe(action === 'retry' ? 1 : 3)
  if (action === 'cancel') expect(onRetry).not.toHaveBeenCalled()
  else if (action === 'confirm') expect(onRetry).toHaveBeenCalledExactlyOnceWith(message.id, 'current-settings')
  else expect(onRetry).toHaveBeenCalledExactlyOnceWith(message.id)
}

it.each(['model', 'reasoning'] as const)('requires confirmation when a rejected %s has no replacement', setting => {
  usePrefsStore.setState({
    pendingHermesModels: { [setting === 'model' ? other : target]: selection },
    pendingHermesReasoning: { [setting === 'model' ? target : other]: 'high' }
  })
  tryRetry(setting, 'cancel')
  tryRetry(setting, 'confirm')
})

it('accepts an explicit replacement only while it is still available', () => {
  usePrefsStore.setState({ pendingHermesModels: { [target]: selection }, pendingHermesReasoning: { [target]: 'high' } })
  tryRetry('model', 'retry')
  tryRetry('reasoning', 'retry')
  usePrefsStore.setState({ disabledHermesModels: { [selection.preferenceKey]: true } })
  tryRetry('model', 'cancel')
})

it.each([
  ['attachment-only empty text', '', 2, '2 个附件'],
  ['attachment-only whitespace text', '   \n ', 1, '1 个附件'],
  ['empty text without attachments', '', 0, '（空消息）']
] as const)('falls back to a readable preview for %s', (_label, text, attachmentCount, expected) => {
  const message: ChatMessage = {
    accountId: 'acct',
    botId: 'b',
    id: 'failed-empty',
    role: 'user',
    delivery: 'failed',
    createdAt: 1,
    text,
    hermesRejectedSetting: 'model',
    ...(attachmentCount > 0 ? {
      attachments: Array.from({ length: attachmentCount }, (_, index) => ({
        id: `att-${index}`,
        name: `file-${index}.png`,
        mimeType: 'image/png',
        size: 128
      }))
    } : {})
  }
  let preview: unknown
  let renders = 0
  function Driver() {
    const tree = ConfigRetry({ message, botActiveSessionId: 'session', onRetry: vi.fn() })
    const [retry, dialog] = tree.props.children
    if (renders++ === 0) retry.props.onClick()
    else preview = dialog.props.children.props.children
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  expect(preview).toBe(expected)
})
