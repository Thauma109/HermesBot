import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { HermesClarifyRecord } from '@/store/hermesClarifyRecords'
import { ClarifyRecord, ClarifyRecords } from './ClarifyRecord'
import { approvalDecisionLabel } from './HermesChatApprovals'

const base: HermesClarifyRecord = {
  id: 'clarify-1',
  outcome: 'submitted',
  questions: [
    { qid: 'q1', question: 'Deploy where?', choices: ['staging', 'prod'] },
    { qid: 'q2', question: 'Targets?', choices: ['mac', 'linux'], multiSelect: true }
  ],
  answers: { q1: 'staging', q2: ['mac', 'linux'] },
  createdAt: 1_700_000_000_000
}

describe('ClarifyRecord', () => {
  it('renders the answered question and the picked choices inline', () => {
    const html = renderToStaticMarkup(React.createElement(ClarifyRecord, { record: base }))
    expect(html).toContain('data-clarify-record="clarify-1"')
    expect(html).toContain('已回答的提问')
    expect(html).toContain('Deploy where?')
    expect(html).toContain('staging')
    expect(html).toContain('mac、linux')
  })

  it('marks cancelled questions as skipped and hides the answers', () => {
    const html = renderToStaticMarkup(
      React.createElement(ClarifyRecord, { record: { ...base, outcome: 'cancelled', answers: {} } })
    )
    expect(html).toContain('已跳过的提问')
    expect(html).toContain('Deploy where?')
    expect(html).not.toContain('staging')
  })

  it('shows 未回答 for questions left blank', () => {
    const html = renderToStaticMarkup(
      React.createElement(ClarifyRecord, {
        record: { ...base, answers: { q1: '  ', q2: [] } }
      })
    )
    expect(html.match(/未回答/g)).toHaveLength(2)
  })
})

describe('approval receipts', () => {
  it('renders a decided approval as a readable record instead of dropping the card', () => {
    const html = renderToStaticMarkup(React.createElement(ClarifyRecord, {
      record: {
        id: 'approval:app-1',
        kind: 'approval',
        outcome: 'submitted',
        questions: [{ qid: 'decision', question: 'Run bash: rm -rf build' }],
        answers: { decision: approvalDecisionLabel('allow_once') },
        createdAt: 1_700_000_000_000
      }
    }))
    expect(html).toContain('已处理的审批')
    expect(html).toContain('Run bash: rm -rf build')
    expect(html).toContain('允许一次')
    expect(html).not.toContain('已回答的提问')
  })

  it('labels every decision kind', () => {
    expect(approvalDecisionLabel('allow_once')).toBe('允许一次')
    expect(approvalDecisionLabel('allow_session')).toBe('本任务内允许')
    expect(approvalDecisionLabel('allow_always')).toBe('始终允许')
    expect(approvalDecisionLabel('deny')).toBe('拒绝')
    expect(approvalDecisionLabel('deny_always')).toBe('始终拒绝')
  })
})

describe('consecutive approval receipts', () => {
  const handled = (number: number): HermesClarifyRecord => ({
    ...base, id: `approval:${number}`, kind: 'approval', createdAt: base.createdAt + number * 60_000,
    questions: [{ qid: 'decision', question: `Protected file ${number}` }],
    answers: { decision: approvalDecisionLabel(number === 2 ? 'deny' : 'allow_once') }
  })

  it('defaults to a closed group with each decision and its original order', () => {
    const html = renderToStaticMarkup(React.createElement(ClarifyRecords, {
      records: [handled(1), handled(2), handled(3)], listItems: true
    }))
    expect(html).toMatch(/^<li[^>]*><details data-approval-record-group="true"/)
    expect(html).not.toMatch(/<details[^>]*\bopen(?:=|\s|>)/)
    expect(html).toContain('3 条')
    expect([...html.matchAll(/data-clarify-record="([^"]+)"/g)].map(([, id]) => id)).toEqual(['approval:1', 'approval:2', 'approval:3'])
    expect(html).toContain('拒绝')
    expect(html).toContain('允许一次')
  })

  it('keeps single approvals and ordinary answers separate from adjacent groups', () => {
    const html = renderToStaticMarkup(React.createElement(ClarifyRecords, {
      records: [handled(1), handled(2), base, handled(3)]
    }))
    expect(html.match(/data-approval-record-group/g)).toHaveLength(1)
    const afterGroup = html.slice(html.indexOf('</details>'))
    expect(afterGroup).toContain('已回答的提问')
    expect(afterGroup).toContain('data-clarify-record="approval:3"')
  })
})
