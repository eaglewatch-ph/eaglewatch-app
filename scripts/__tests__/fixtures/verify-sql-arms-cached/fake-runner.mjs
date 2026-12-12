// Stand-in for scripts/verify-sql-arms.mjs in verify-sql-arms-cached.test.ts: `node fake-runner.mjs <spec path> [--attempt-id <id>]`, cwd = the fake repo.
// Logs its argv to $FAKE_DIR/calls.log, writes the REAL ledger records (beginAttempt / endAttempt, so the wrapper's completion evidence is
// the genuine article) and behaves as $FAKE_BEHAVIOUR (JSON, spec name -> behaviour) says:
//   code       exit code (default 0)
//   record     'auto' (pass if code 0 else fail) | 'pass' | 'fail' | 'running' (BEGIN only) | 'absent' (no record) | 'other-id' (a pass under another id)
//   execHash   what END records as execHash (default: sha256 of exports/<name>.txt read at start, i.e. what the fake tracer answers)
//   ops        [{ op:'write', file, content } | { op:'rm', file }]  applied (relative to cwd) before END, i.e. "while the spec runs"
//   revoke     [spec names]  a failed attempt is recorded for each, as another worktree's run would
//   concurrent [{ spec, state: 'running' | 'pass' }]  another session's attempt of that spec: BEGIN only (pid = the driver, alive for the whole run) or BEGIN + END pass
//   sleep      ms to wait after BEGIN, so overlapping runs are observable; start/end times go to $FAKE_DIR/spans.log
//   hang       true: write ready-<name> and wait for SIGTERM (records `interrupted`, exits 143)
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { beginAttempt, endAttempt, newAttemptId } from '../../../lib/sql-arms-attempts.mjs'

const argv = process.argv.slice(2)
const name = path.basename(argv[0])
const ix = argv.indexOf('--attempt-id')
const attemptId = ix === -1 ? undefined : argv[ix + 1]
const dir = process.env.FAKE_DIR
const b = (JSON.parse(process.env.FAKE_BEHAVIOUR ?? '{}')[name]) ?? {}
const sha = (s) => createHash('sha256').update(s).digest('hex')
const read = (rel) => { try { return fs.readFileSync(path.join(process.cwd(), rel), 'utf8') } catch { return '' } }

fs.appendFileSync(path.join(dir, 'calls.log'), `${JSON.stringify({ name, argv })}\n`)
console.log(`ran ${name} ${argv.slice(1).join(' ')}`)
const record = b.record ?? 'auto'
const t0 = Date.now()
const startHash = sha(read(`exports/${name}.txt`))
if (record !== 'absent' && record !== 'other-id') await beginAttempt({ spec: name, attemptId: attemptId ?? newAttemptId(), worktree: process.cwd() })

if (b.hang) {
  process.on('SIGTERM', async () => {
    await endAttempt({ spec: name, attemptId, outcome: 'interrupted', execHash: null })
    process.exit(143)
  })
  fs.writeFileSync(path.join(dir, `ready-${name}`), 'x')
  setTimeout(() => {}, 60_000)
} else {
  for (const o of b.ops ?? []) {
    const f = path.join(process.cwd(), o.file)
    if (o.op === 'rm') fs.rmSync(f, { force: true })
    else { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.content) }
  }
  for (const spec of b.revoke ?? []) {
    const id = newAttemptId()
    await beginAttempt({ spec, attemptId: id, worktree: '/elsewhere' })
    await endAttempt({ spec, attemptId: id, outcome: 'fail', execHash: null })
  }
  for (const c of b.concurrent ?? []) {
    const id = newAttemptId()
    await beginAttempt({ spec: c.spec, attemptId: id, worktree: '/elsewhere', pid: process.ppid })
    if (c.state === 'pass') await endAttempt({ spec: c.spec, attemptId: id, outcome: 'pass', execHash: sha(read(`exports/${c.spec}.txt`)) })
  }
  if (b.sleep) await new Promise((r) => setTimeout(r, b.sleep))
  fs.appendFileSync(path.join(dir, 'spans.log'), `${JSON.stringify({ name, start: t0, end: Date.now() })}\n`)
  const code = b.code ?? 0
  const execHash = b.execHash ?? startHash
  if (record === 'other-id') {
    const other = newAttemptId()
    await beginAttempt({ spec: name, attemptId: other, worktree: process.cwd() })
    await endAttempt({ spec: name, attemptId: other, outcome: 'pass', execHash })
  } else if (record !== 'absent' && record !== 'running') {
    await endAttempt({ spec: name, attemptId, outcome: record === 'auto' ? (code === 0 ? 'pass' : 'fail') : record, execHash: record === 'fail' ? null : execHash })
  }
  if (code !== 0) console.error(`boom from ${name}`)
  process.exit(code)
}
