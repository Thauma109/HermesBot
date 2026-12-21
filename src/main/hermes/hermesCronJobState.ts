import { asObj, trimStr } from '@shared/parse'
import { sanitizeErrorDetail } from '../secretRedaction'

// The API and Dashboard can report a claimed execution before the job itself says "running".
export function cronJobExecution(row: Record<string, unknown>) {
  const state = typeof row.state === 'string' && row.state ? row.state : undefined
  const activeExecution = (execution: unknown) =>
    execution !== null && typeof execution === 'object' && 'status' in execution &&
    (execution.status === 'claimed' || execution.status === 'running')
  const running = row.running === true || state === 'running' ||
    activeExecution(row.live_execution) || activeExecution(row.latest_execution)
  return { state, running }
}

const writeFailures = {
  create: '创建定时任务失败',
  update: '更新定时任务失败',
  pause: '暂停定时任务失败',
  resume: '恢复定时任务失败',
  run: '触发定时任务失败',
  cancel: '停止定时任务失败',
  delete: '删除定时任务失败',
  blueprint: '创建蓝图定时任务失败'
}
export type CronWriteAction = keyof typeof writeFailures

export function cronWriteError(receipt: unknown, action: CronWriteAction, jobId?: string, apiKey?: string): string | undefined {
  const row = asObj(receipt)
  if (receipt === false || row?.ok === false || row?.success === false) {
    const detail = trimStr(row?.detail) || trimStr(row?.message) || trimStr(row?.error)
    return sanitizeErrorDetail(detail, [apiKey]) || writeFailures[action]
  }
  if (!jobId || !row) return
  // Trigger and cancellation receipts may use the top-level id for an execution.
  const job = asObj(row.job)
  const ids = [row.job_id, row.jobId, job?.id, job?.job_id, job?.jobId]
  if (!job && action !== 'run' && action !== 'cancel') ids.push(row.id)
  if (ids.some(id => typeof id === 'string' && id && id !== jobId)) {
    return '网关返回的定时任务 ID 不匹配，请刷新后核对'
  }
}
