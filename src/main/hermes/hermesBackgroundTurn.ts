import type { HermesBackgroundProcess, HermesToolCallDetail } from '@shared/ipc'
import { obj, str, type JsonRecord } from './hermesDashboard'
import { hiddenHermesTranscriptRow, isHermesTranscriptTurnStart, parseTimestampMs } from './hermesTranscriptMapper'

import { backgroundHandle, backgroundProcessId, toolObject } from './hermesBackgroundHandle'
const secretName = '[\\w-]{0,96}(?:api[_-]?key|access[_-]?key|token|password|passwd|passphrase|secret|authorization|cookie)[\\w-]{0,64}'
const secretValue = `(?:"(?:[^"\\\\]|\\\\[\\s\\S])*(?:"|$)|'(?:[^'])*(?:'|$)|[^\\s,;&"'}]+)`
const secretAssignment = new RegExp(`((?:^|[^\\w-])(?:${secretName}["']?[ \\t]*[:=][ \\t]*|--(?:${secretName}|user|proxy-user)(?:=|[ \\t]+)))${secretValue}`, 'gi')

// Command and output are displayed as plain text only, and never placed in diagnostics.
export function redactBackgroundText(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[PRIVATE KEY REDACTED]')
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^/\s@]+@/gi, '$1***@')
    .replace(/([?&](?:key|api[_-]?key|(?:access_|refresh_)?token|code|state|sig(?:nature)?|secret|x-(?:amz|goog)-(?:credential|signature|security-token))=)[^&\s"'<>]+/gi, '$1***')
    .replace(/(["'])([ \t]*(?:proxy-authorization|authorization|set-cookie|cookie)[ \t]*:[ \t]*)[^\r\n]*?(?:\1|$)/gi, '$1$2***$1')
    .replace(/^([ \t]*(?:proxy-authorization|authorization|set-cookie|cookie)[ \t]*:[ \t]*)[^\n]*/gim, '$1***')
    .replace(/((?:Basic|Bearer)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/(^|[ \t;])(-u[ \t]+)(?:"[^"\n]*:[^"\n]*"|'[^'\n]*:[^'\n]*'|[^\s:]+:[^\s;&]+)/gm, '$1$2***')
    .replace(/\b(?:sk-[A-Za-z0-9._-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***')
    .replace(secretAssignment, '$1***')
}

type Launch = Pick<HermesBackgroundProcess, 'id' | 'pid' | 'commandText' | 'commandTruncated'>

function terminalLaunch(input: unknown, output: unknown, fromLiveEvent = false, confirmedId?: string): Launch | undefined {
  const result = toolObject(output)
  const id = confirmedId ?? backgroundHandle(result)
  if (!id) return
  const args = toolObject(input)
  const command = str(args.command) || str(args.cmd)
  const commandText = command ? redactBackgroundText(command).slice(0, 48_000) : undefined
  const pid = result.pid
  // The gateway can project a 4,096-character preview into a live tool event.
  const commandTruncated = command.length > 48_000 || (fromLiveEvent && command.length === 4_096)
  return { id, commandText, ...(commandTruncated && { commandTruncated }),
    ...(typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && { pid }) }
}

export function liveBackgroundLaunches(tools: Iterable<HermesToolCallDetail>): Launch[] {
  const launches: Launch[] = []
  for (const tool of tools) {
    if (tool.name !== 'terminal') continue
    const launch = terminalLaunch(tool.arguments, tool.output, true, tool.backgroundProcessId)
    if (launch) launches.push(launch)
  }
  return launches
}

// A call ID is scoped to its turn. Text mentioning a handle is never a process receipt.
function* pairedProcessCalls(rows: JsonRecord[]) {
  const calls = new Map<string, { name: string; args: JsonRecord }>()
  for (const row of rows) {
    if (isHermesTranscriptTurnStart(row)) calls.clear()
    // Completion notices are model-only rows with trusted display metadata. Ordinary
    // user text that quotes the same message cannot retire a process record.
    if (row.role === 'user' && row.display_kind === 'process_complete') {
      const notice = str(row.content).match(/^\[IMPORTANT: Background process (proc_[a-f0-9]{12}) (?:completed normally|exited|terminated by [^\n]+?|marked lost because the process backend disappeared) \(exit code [^\n)]+\)\./)
      if (notice) {
        const id = notice[1]!
        yield { name: 'process_manage', args: { action: 'poll', session_id: id } as JsonRecord,
          result: { session_id: id, status: 'exited' } as JsonRecord, row }
      }
    }
    if (hiddenHermesTranscriptRow(row)) continue
    if (row.role === 'assistant' && Array.isArray(row.tool_calls)) {
      for (const item of row.tool_calls) {
        const call = obj(item)
        const fn = obj(call.function)
        const name = str(fn.name || call.name)
        if ((name === 'terminal' || name === 'process_manage') && str(call.id)) {
          calls.set(str(call.id), { name, args: toolObject(fn.arguments ?? call.arguments) })
        }
      }
    } else if (row.role === 'tool') {
      const key = str(row.tool_call_id)
      const call = calls.get(key)
      if (!call) continue
      calls.delete(key)
      yield { ...call, result: toolObject(row.content), row }
    }
  }
}

export function storedBackgroundLaunches(rows: JsonRecord[], wanted: ReadonlySet<string>): Launch[] {
  const launches: Launch[] = []
  for (const { name, args, result } of pairedProcessCalls(rows)) {
    const id = backgroundHandle(result)
    if (name !== 'terminal' || !id || !wanted.has(id)) continue
    const launch = terminalLaunch(args, result, false, id)
    if (launch) launches.push(launch)
  }
  return launches
}

// Legacy rosters attest the number running, not which handles are alive. These are
// timestamped last observations from the selected session, never live status claims.
export function recordedBackgroundProcesses(rows: JsonRecord[]): HermesBackgroundProcess[] {
  const records = new Map<string, HermesBackgroundProcess>()
  const observe = (id: string, result: JsonRecord, observedAt: number, fromList: boolean, launch?: Launch) => {
    if (!backgroundProcessId.test(id)) return
    if (['exited', 'killed', 'lost', 'not_found', 'completed'].includes(str(result.status))) {
      records.delete(id)
      return
    }
    if (!launch && result.status !== 'running' && result.process_running !== true) return
    const previous = records.get(id)
    const output = result.output_tail ?? result.output ?? result.output_preview
    const command = str(result.command)
    const useCommand = !previous?.commandText || (previous.commandTruncated && !fromList)
    const commandPart = useCommand && command ? { commandText: redactBackgroundText(command).slice(0, 48_000),
      commandTruncated: command.length > 48_000 || (fromList && command.length >= 200) } : {}
    const resultPart = typeof output === 'string' ? { resultText: redactBackgroundText(output).slice(-32_768),
      resultTruncated: typeof result.output_preview === 'string' || output.length > 32_768 ||
        Boolean(result.output_cut) || (typeof result.total_lines === 'number' && result.total_lines > output.split('\n').length) } : {}
    const pid = result.pid
    records.delete(id)
    records.set(id, { ...previous, ...commandPart, ...launch, id, status: 'unknown', ...resultPart,
      ...(Number.isFinite(observedAt) && { observedAt }),
      ...(typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && { pid }) })
  }
  for (const { name, args, result, row } of pairedProcessCalls(rows)) {
    const observedAt = parseTimestampMs(row.timestamp ?? row.created_at, NaN)
    if (name === 'terminal') {
      const launch = terminalLaunch(args, result)
      if (launch) observe(launch.id, result, observedAt, false, launch)
    } else if (args.action === 'list' && Array.isArray(result.processes)) {
      for (const item of result.processes) {
        const process = obj(item)
        observe(str(process.session_id), process, observedAt, true)
      }
    } else if (['poll', 'wait', 'log', 'kill'].includes(str(args.action))) {
      const request = str(args.session_id).trim().replace(/^proc_/, '')
      const id = str(result.session_id) || str(args.session_id)
      // A short ID is usable only when the gateway resolves and echoes a matching full handle.
      if (/^[a-f0-9]{4,12}$/.test(request) && id.startsWith('proc_' + request)) observe(id, result, observedAt, false)
    }
  }
  return [...records.values()].reverse()
}
