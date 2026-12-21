import { expect, it } from 'vitest'
import { hermesBackgroundLogPath } from './hermesBackgroundLog'

it('recognizes an absolute literal stdout log on a simple command after a leading comment', () => {
  expect(hermesBackgroundLogPath('# start worker\npython3 run.py --target G4 > /workspace/jobs/deploy.log 2>&1')).toBe('/workspace/jobs/deploy.log')
  expect(hermesBackgroundLogPath("node worker.js >> '/work/first job/task.log'")).toBe('/work/first job/task.log')
})

it.each([
  'worker > "$HOME/log.log"', 'worker > /tmp/../other/deploy.log', 'worker > /tmp/.ssh/keys.log',
  'worker > /tmp/private-key.log', 'worker > /tmp/file.log; do-other', "echo 'worker > /tmp/fake.log'",
  'worker # > /tmp/fake.log', 'echo "unclosed > /tmp/fake.log', 'cat <<EOF\nworker > /tmp/fake.log\nEOF',
  'echo "$(run)" > /tmp/fake.log', 'echo foo\\\n > /tmp/log.log', 'true && worker > /tmp/log.log',
  'worker > /tmp/a.log 2>&1 & launch', 'worker > /tmp/secret.log', 'worker > relative.log',
  '# comment > /tmp/log.log', 'echo --flag 2> /tmp/error.log', 'worker > /tmp/log.log"|other"'
])('does not interpret unsafe or ambiguous shell text: %s', command => {
  expect(hermesBackgroundLogPath(command)).toBeUndefined()
})
