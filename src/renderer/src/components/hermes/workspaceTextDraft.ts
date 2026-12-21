export const textareaText = (text: string) => text.replace(/\r\n?/g, '\n')

// The textarea exposes LF for every separator. Reapply the original separators outside
// this edit, and prefer a neighbouring separator for newly inserted lines.
export function editWorkspaceText(raw: string, next: string, caret: number): string {
  if (!raw.includes('\r')) return next
  const before = textareaText(raw)
  if (next === before) return raw
  const endings = raw.match(/\r\n|[\r\n]/g)!
  let start = 0
  const limit = Math.min(before.length, next.length, caret)
  while (start < limit && before[start] === next[start]) start++
  let oldEnd = before.length
  let newEnd = next.length
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  const first = before.slice(0, start).split('\n').length - 1
  const removed = before.slice(start, oldEnd).split('\n').length - 1
  const inserted = next.slice(start, newEnd).split('\n').length - 1
  const localEnding = endings[first + removed - 1] ?? endings[first] ?? '\n'
  let index = 0
  let previous = ''
  return next.replace(/\n/g, (_, offset: number) => {
    const i = index++
    let ending = i < first + removed ? endings[i]! : localEnding
    if (i >= first + inserted) ending = endings[i - inserted + removed]!
    // A bare CR touching a bare LF would collapse two visible breaks into one.
    if (previous === '\r' && ending === '\n' && next[offset - 1] === '\n') ending = '\r\n'
    previous = ending
    return ending
  })
}
