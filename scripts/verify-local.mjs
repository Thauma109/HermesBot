import { spawnSync } from 'node:child_process'

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : undefined
}

function snapshot() {
  const head = git('rev-parse', '--verify', 'HEAD')
  const changes = git('status', '--porcelain', '--untracked-files=normal')
  const state = changes === undefined ? 'unknown' : changes ? 'dirty' : 'clean'
  console.log(`HEAD=${head ?? 'unknown'} (${state})`)
  return { head, state }
}

function npm(...args) {
  console.log(`> npm ${args.join(' ')}`)
  const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const result = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.error) console.error(result.error.message)
  if (result.status !== 0) process.exit(result.status ?? 1)
}

console.log(`Node ${process.version} · ${process.platform}/${process.arch}`)
const before = snapshot()
npm('test', '--', '--pool=threads', '--maxWorkers=1')
npm('run', 'build')
const after = snapshot()
if (before.head !== after.head) {
  console.error('验证期间 HEAD 发生变化，请重新验证。')
  process.exit(1)
}
if (!after.head || before.state !== 'clean' || after.state !== 'clean') {
  console.log('开发自检通过。工作区有改动或 Git 状态不可确认，不能作为最终提交的验证证据。')
} else {
  console.log(`本机测试、类型检查与构建通过 · ${after.head}`)
}
