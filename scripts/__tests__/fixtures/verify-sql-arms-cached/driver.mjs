// Runs the wrapper in its OWN process for verify-sql-arms-cached.test.ts (runSpecs installs process signal handlers and the wrapper
// may exit the process, so it never runs inside the test worker). `node driver.mjs <config.json>`. The exit code is the wrapper's.
//
//   mode 'plan-run'  plan with makePlan (cfg.flags), write the plan to cfg.planOut, optionally hold the slot while "queued" and apply
//                    cfg.duringWait ops, then runPlan(plan)
//   mode 'cli'       main(cfg.argv): the real argument parsing, plan-file reading and dispatch
//
// Fake world (nothing here touches docker or the real home): the tracer answers from the fake repo (`scripts/sql-arms/<n>` and
// `inputs/<n>.sql` are what a spec "reads", sha256 of `exports/<n>.txt` is its exportHash; a missing exports file is a trace failure),
// the image id is constant, the shared inputs are `shared.txt`, and the slot library gets a private lock dir and a fast poll.
// `solo/<n>.txt` (read by the tracer; 'true' | 'false') is the trace's `solo` field; no file => the field is absent (unknown => runs alone).
// cfg.slots = the machine-wide slot budget (default 1); cfg.env can set SQLARMS_PARALLEL; cfg.slotWaitMs = the slot wait bound (default 30 s);
// cfg.yieldWaitMs = how long a run that gave up its slot to a priority ticket waits for the ticket to clear.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { release, tryAcquire } from '../../../pipeline/lib/locks.mjs'
import { installInterruptHandlers } from '../../../lib/sql-arms-exec.mjs'
import { beginAttempt, endAttempt, newAttemptId } from '../../../lib/sql-arms-attempts.mjs'
import { main, runPlan } from '../../../verify-sql-arms-cached.mjs'
import { makePlan } from '../../../lib/sql-arms-cache.mjs'

const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const root = cfg.root
const sha = (s) => createHash('sha256').update(s).digest('hex')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const env = {
  PATH: process.env.PATH ?? '',
  HOME: cfg.home,
  SQLARMS_CACHE_DIR: cfg.cacheDir,
  PIPELINE_MACHINE_ID: 'test-machine-0001',
  FAKE_DIR: cfg.fakeDir,
  FAKE_BEHAVIOUR: JSON.stringify(cfg.behaviour ?? {}),
  ...(cfg.env ?? {}),
}
const deps = {
  traceSpec: async (name) => {
    let text
    try { text = fs.readFileSync(path.join(root, 'exports', `${name}.txt`), 'utf8') } catch { return { ok: false, why: 'fake tracer: no exports file' } }
    let solo
    try { solo = fs.readFileSync(path.join(root, 'solo', `${name}.txt`), 'utf8').trim() === 'true' } catch { /* no field */ }
    return { ok: true, observed: [`scripts/sql-arms/${name}`, `inputs/${name}.sql`], exportHash: sha(text), image: 'postgres:17-alpine', ...(solo === undefined ? {} : { solo }) }
  },
  imageIdOf: () => `sha256:${'1'.repeat(64)}`,
  sharedInputs: ['shared.txt'],
  slot: { slots: cfg.slots ?? 1, waitMs: cfg.slotWaitMs ?? 30_000, pollMs: 20 },
  ...(cfg.yieldWaitMs ? { yieldWaitMs: cfg.yieldWaitMs } : {}),
  parallelRetryMs: 50,
  lockOpts: { dir: cfg.lockDir },
  // cfg.orderLog: a file that gets one line per signal-handler install, with how many priority tickets were visible at that instant
  // (the wrapper must install its handlers BEFORE it makes a ticket other processes can see).
  ...(cfg.orderLog ? { runInternals: { installInterruptHandlers: (o) => {
    const dir = path.join(cfg.lockDir, 'sqlarms-priority')
    const seen = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length : 0
    fs.appendFileSync(cfg.orderLog, `handlers-installed tickets-visible=${seen}\n`)
    installInterruptHandlers(o)
  } } } : {}),
  gitInfo: () => ({ head: 'abc1234def', branch: 'feat/x', worktree: root }),
  // cfg.listings: the spec listing each successive call answers (the last one repeats), to model a spec added mid-run.
  ...(cfg.listings ? { listSpecs: ((lists, i = 0) => () => lists[Math.min(i++, lists.length - 1)])(cfg.listings) } : {}),
  ...(cfg.frozen ? { frozenProofs: cfg.frozen.proofs, frozenShared: cfg.frozen.shared, listChanged: () => JSON.parse(fs.readFileSync(path.join(cfg.fakeDir, 'changed.json'), 'utf8')) } : {}),
}

async function applyOps(ops = []) {
  for (const o of ops) {
    const f = path.join(root, o.file ?? '')
    if (o.op === 'rm') fs.rmSync(f, { force: true })
    else if (o.op === 'write') { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.content) }
    else if (o.op === 'ledger-running') await beginAttempt({ spec: o.spec, attemptId: newAttemptId(), worktree: '/elsewhere' }, { env }) // this process stays alive
    else if (o.op === 'ledger-fail') {
      const id = newAttemptId()
      await beginAttempt({ spec: o.spec, attemptId: id, worktree: '/elsewhere' }, { env })
      await endAttempt({ spec: o.spec, attemptId: id, outcome: 'fail', execHash: null }, { env })
    }
  }
}

let code
if (cfg.mode === 'cli') {
  code = await main({ argv: cfg.argv, env, root, runnerEntry: cfg.runnerEntry, deps })
} else {
  const plan = await makePlan({ root, base: 'c'.repeat(40), flags: cfg.flags, env, deps })
  if (cfg.planOut) fs.writeFileSync(cfg.planOut, JSON.stringify(plan))
  // cfg.holdSlot: true = hold slot 1, a number N = hold slots 1..N (a full queue when N is the budget)
  const held = []
  for (let i = 1; i <= (cfg.holdSlot === true ? 1 : cfg.holdSlot || 0); i++) {
    const h = tryAcquire(`sqlarms-all-${i}`, { dir: cfg.lockDir })
    if (!h.acquired) throw new Error('driver: could not take the slot it was meant to hold')
    held.push(h)
  }
  const running = runPlan({ plan, root, runnerEntry: cfg.runnerEntry, env, deps })
  if (held.length > 0) {
    await sleep(cfg.waitMs ?? 400) // runPlan is now queued behind the slot
    await applyOps(cfg.duringWait)
    for (const h of held) release(h.lock)
  }
  code = await running
}
process.exit(code)
