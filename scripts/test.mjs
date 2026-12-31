// Zero-dependency test launcher. Run `npm test` from the bundle directory with
// any Node 20+ runtime. This plugin does not import DSH internals at runtime.
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const requested = process.argv.slice(2)
const tests = requested.length > 0
  ? requested
  : ['test/quality.test.mjs', 'test/orchestrator.test.mjs', 'test/project-switch.test.mjs']

const result = spawnSync(process.execPath, ['--test', '--test-isolation=none', ...tests], {
  cwd: root,
  stdio: 'inherit',
})
if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
if (result.signal) process.exit(1)
process.exit(result.status ?? 1)
