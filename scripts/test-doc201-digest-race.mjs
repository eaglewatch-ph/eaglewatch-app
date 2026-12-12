#!/usr/bin/env node
// scripts/test-doc201-digest-race.mjs — the sanctioned runner for scripts/test_doc201_digest_race.sh, the two-real-session race harness for the
// doc201 weekly digest claim (doc201_overdue_digest_claim / doc201_digest_claim_take). MANUAL, LOCAL / PRIVATE STACK ONLY: not in CI, not in verify.
// The harness seeds committed fixtures and removes them on exit, so it must never point at a shared stack (e2e-ci, eaglewatch-pipeline).
//   npm run test:doc201-digest-race -- --container supabase_db_<private-stack>   → last line "digest race: ALL PASS"
//   DB_CONTAINER=supabase_db_<private-stack> npm run test:doc201-digest-race     (the harness's own default is the doc201-hard-soft-copy stack)
// Runs the harness with inherited stdin / stderr and a teed stdout, exits with the harness's code, and fails non-zero unless the harness's
// last output line is exactly "digest race: ALL PASS" (a harness that exits 0 early must not read as a pass).
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HARNESS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test_doc201_digest_race.sh')
const PASS_LINE = 'digest race: ALL PASS'
const SHARED_STACK = /e2e-ci|eaglewatch-pipeline/
const usage = 'usage: test-doc201-digest-race.mjs [--container <db container name>]  (or DB_CONTAINER in the environment)'

const args = process.argv.slice(2)
let container = process.env.DB_CONTAINER || null
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '--container') {
    container = args[++i] ?? ''
    if (!container) { console.error(`--container needs a value. ${usage}`); process.exit(2) }
  } else if (a.startsWith('--container=')) {
    container = a.slice('--container='.length)
    if (!container) { console.error(`--container needs a value. ${usage}`); process.exit(2) }
  } else {
    console.error(`unknown argument "${a}". ${usage}`)
    process.exit(2)
  }
}

if (container !== null) {
  if (SHARED_STACK.test(container)) {
    console.error(`refusing "${container}": the race harness seeds and deletes committed fixtures, so it runs on a PRIVATE stack only, never a shared one (e2e-ci, eaglewatch-pipeline).`)
    process.exit(2)
  }
  // A clear message instead of the harness's first docker error. Read-only.
  const probe = spawnSync('docker', ['inspect', '--format', '{{.State.Running}}', container], { encoding: 'utf8' })
  if (probe.error || probe.status !== 0) {
    console.error(`database container "${container}" was not found (or docker is not available): ${(probe.error?.message ?? probe.stderr ?? '').trim()}`)
    console.error('start the private Supabase stack first and pass its db container (supabase_db_<project_id>) with --container or DB_CONTAINER.')
    process.exit(2)
  }
  if (probe.stdout.trim() !== 'true') {
    console.error(`database container "${container}" exists but is not running.`)
    process.exit(2)
  }
}

const child = spawn('bash', [HARNESS], {
  stdio: ['inherit', 'pipe', 'inherit'],
  env: container ? { ...process.env, DB_CONTAINER: container } : process.env,
})
let last = ''
let carry = ''
child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk)
  const lines = (carry + chunk.toString('utf8')).split('\n')
  carry = lines.pop() ?? ''
  for (const l of lines) if (l.trim() !== '') last = l.trim()
})
child.on('error', (e) => { console.error(`could not start the harness: ${e.message}`); process.exit(2) })
child.on('close', (code, signal) => {
  if (carry.trim() !== '') last = carry.trim()
  if (code !== 0) {
    console.error(`the harness exited ${code ?? `by signal ${signal}`}`)
    process.exit(code ?? 1)
  }
  if (last !== PASS_LINE) {
    console.error(`the harness exited 0 but its last output line was ${JSON.stringify(last)}, not "${PASS_LINE}": treating it as a failure`)
    process.exit(1)
  }
  process.exit(0)
})
