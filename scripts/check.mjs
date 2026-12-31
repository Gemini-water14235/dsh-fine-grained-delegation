// Dependency-free syntax and JSON check used by `npm run check`.
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function walk(directory, predicate) {
  const files = []
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules' || entry === '.git') continue
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) files.push(...walk(path, predicate))
    else if (predicate(path)) files.push(path)
  }
  return files
}

let failed = false
for (const file of walk(root, path => path.endsWith('.js') || path.endsWith('.mjs'))) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' })
  if (result.status !== 0) {
    failed = true
    console.error(`syntax check failed: ${relative(root, file)}`)
  }
}

for (const file of walk(root, path => path.endsWith('.json'))) {
  try {
    JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    failed = true
    console.error(`invalid JSON: ${relative(root, file)}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

if (failed) process.exit(1)
console.log('fine-grained-delegation: syntax and JSON checks passed')
