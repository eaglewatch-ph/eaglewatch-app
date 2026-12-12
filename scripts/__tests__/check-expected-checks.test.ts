// Directions 9–12 of `npm run lint:checks` (the merge queue), their trigger/step readers, and the registry entry for
// `Queue gate`. The pure analysis functions live in scripts/lib/expected-checks-matchers.mjs; the REAL workflows are
// mutated here (a trigger removed, a ref swapped), because a direction that only passes on fixtures proves nothing about
// the files it guards — each mutation below must turn the repo's own green run red.
//
// Existing directions 1–8 stay covered by ./expected-checks-matchers.test.ts and ./expected-checks-always-docs-only.test.ts.

import { readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { describe, it, expect } from 'vitest'
import {
  parseWorkflowTriggers,
  parseWorkflowJobs,
  reportedByOf,
  queueModeActive,
  mergeGroupReportingProblems,
  statusWriterProblems,
  mergeGroupJobProblems,
  requiredChecksProblems,
  readRequiredChecks,
  queueGateTrustProblems,
  actionsWriterProblems,
  queueSweepTrustProblems,
  registrationShapeProblems,
  KNOWN_NON_GATES,
  unregisteredJobs,
  unregisteredWorkflows,
} from '../lib/expected-checks-matchers.mjs'
import {
  EXPECTED_CHECKS,
  NON_GATING_JOBS,
  ADVISORY_CHECKS,
  expectedFor,
  reportedByOf as registryReportedByOf,
} from '../lib/expected-checks.mjs'

const wfDir = '.github/workflows'
const files = readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f))
const real = new Map<string, string>(files.map((f) => [`${wfDir}/${f}`, readFileSync(`${wfDir}/${f}`, 'utf-8')]))
const REQUIRED = ['Typecheck + Vitest', 'Static guards', 'Vercel', 'Test integrity', 'Hard-stop scan', 'Queue gate']

/** The real workflows with one file's text rewritten. */
function withFile(file: string, edit: (body: string) => string, into = real): Map<string, string> {
  const out = new Map(into)
  const rel = `${wfDir}/${file}`
  const body = out.get(rel)
  if (body === undefined) throw new Error(`no ${rel}`)
  const next = edit(body)
  expect(next, `the edit of ${file} changed nothing`).not.toBe(body)
  out.set(rel, next)
  return out
}
const without = (file: string, into = real) => {
  const out = new Map(into)
  out.delete(`${wfDir}/${file}`)
  return out
}
const dropMergeGroup = (body: string) => body.replace(/ {2}merge_group:\n {4}types: \[checks_requested\]\n/, '')

// ── the repo itself ─────────────────────────────────────────────────────────

describe('the repo itself', () => {
  it('lint:checks passes (all twelve directions, the queue active)', () => {
    const r = spawnSync(process.execPath, ['scripts/check-expected-checks.mjs'], { encoding: 'utf-8' })
    expect(r.stdout + r.stderr).toContain('check-expected-checks: OK')
    expect(r.status).toBe(0)
  })

  it('the queue is detected as active, and every direction is clean on the real workflows', () => {
    expect(queueModeActive(EXPECTED_CHECKS, real)).toBe(true)
    expect(mergeGroupReportingProblems(EXPECTED_CHECKS, real)).toEqual([])
    expect(statusWriterProblems(real)).toEqual([])
    expect(mergeGroupJobProblems(real, REQUIRED, NON_GATING_JOBS)).toEqual([])
    expect(queueGateTrustProblems(real)).toEqual([])
  })

  it('.claude/pipeline.yml lists Queue gate as a required check', () => {
    const required = readRequiredChecks(readFileSync('.claude/pipeline.yml', 'utf-8'))
    expect(required).toEqual(expect.arrayContaining(['Queue gate', 'Static guards', 'Typecheck + Vitest']))
    expect(requiredChecksProblems(required)).toEqual([])
  })

  it('queue-gate.yml registers cleanly: no unregistered workflow or job (Queue gate itself and its five legs)', () => {
    const registered = new Set(EXPECTED_CHECKS.map((c: { workflow: string }) => c.workflow))
    expect(unregisteredWorkflows(real, registered, KNOWN_NON_GATES)).toEqual([])
    expect(unregisteredJobs(real, EXPECTED_CHECKS, ADVISORY_CHECKS, KNOWN_NON_GATES, NON_GATING_JOBS)).toEqual([])
    for (const job of ['decide', 'replay', 'embed', 'webkit', 'e2e']) {
      expect(NON_GATING_JOBS.has(`queue-gate.yml:${job}`), job).toBe(true)
    }
    for (const f of ['queue-gate-acceptance.yml', 'queue-intake.yml', 'queue-guards.yml']) {
      expect(KNOWN_NON_GATES.get(f)?.trim(), f).toBeTruthy()
    }
  })

  it('none of the four workflows Queue gate calls triggers on merge_group itself (they see it only through the caller)', () => {
    for (const f of ['migration-replay.yml', 'embed-probe.yml', 'datetime-webkit.yml', 'e2e.yml']) {
      const t = parseWorkflowTriggers(real.get(`${wfDir}/${f}`)!)
      expect(t.ok, f).toBe(true)
      if (t.ok) {
        expect(t.events?.has('merge_group'), f).toBe(false)
        expect(t.events?.has('workflow_call'), f).toBe(true)
      }
    }
  })

  it('every workflow\'s `on:` is readable by the trigger parser', () => {
    for (const [rel, body] of real) expect(parseWorkflowTriggers(body), rel).toMatchObject({ ok: true })
  })
})

// ── registry ────────────────────────────────────────────────────────────────

describe('registry: Queue gate', () => {
  const entry = EXPECTED_CHECKS.find((c: { name: string }) => c.name === 'Queue gate')

  it('is registered like its siblings: always, a check run, against queue-gate.yml, since queue-gate.yml', () => {
    expect(entry).toEqual({
      name: 'Queue gate',
      workflow: '.github/workflows/queue-gate.yml',
      when: 'always',
      reportedBy: 'check',
      since: 'queue-gate.yml',
    })
    expect(registrationShapeProblems(entry)).toEqual([])
  })

  it('reportedByOf defaults to check; the registry\'s self-contained copy agrees with the matchers\' on every shape', () => {
    expect(reportedByOf({})).toBe('check')
    expect(reportedByOf({ reportedBy: 'status' })).toBe('status')
    for (const reg of [{}, { reportedBy: 'check' }, { reportedBy: 'status' }, { reportedBy: undefined }, { reportedBy: 'bogus' }]) {
      expect(registryReportedByOf(reg)).toBe(reportedByOf(reg))
    }
    // expected-checks.mjs is checked out ALONE from the base branch by two workflows: it must import nothing
    expect(readFileSync('scripts/lib/expected-checks.mjs', 'utf-8')).not.toMatch(/^\s*(?:import\b|export\s+\{[^}]*\}\s+from\b|export\s+\*\s+from\b)/m)
    // Static guards and Typecheck + Vitest omit the field and are check runs.
    for (const name of ['Static guards', 'Typecheck + Vitest']) {
      expect(reportedByOf(EXPECTED_CHECKS.find((c: { name: string }) => c.name === name))).toBe('check')
    }
    expect(reportedByOf(EXPECTED_CHECKS.find((c: { name: string }) => c.name === 'Test integrity'))).toBe('status')
  })

  it('a PR whose merge base lacks queue-gate.yml owes no Queue gate; with the file it does; a caller that does not ask never owes it', () => {
    const names = (opts?: Parameters<typeof expectedFor>[1]) => expectedFor(['docs/a.md'], opts).map((c: { name: string }) => c.name)
    expect(names({ baseHas: () => false })).not.toContain('Queue gate')
    expect(names({ baseHas: (p: string) => p === '.github/workflows/queue-gate.yml' })).toContain('Queue gate')
    // `npm run merge` judges a PR head without asking: exactly as before the queue existed
    expect(names()).not.toContain('Queue gate')
    expect(names({ reviewCheck: true })).not.toContain('Queue gate')
    // `since` un-obliges only the registration that carries it
    expect(names({ baseHas: () => false })).toContain('Static guards')
  })

  it('shape: since must be a bare workflow filename; check is spelled only on an always registration', () => {
    const base = { name: 'X', workflow: '.github/workflows/x.yml', when: 'always' }
    expect(registrationShapeProblems({ ...base, since: 'queue-gate.yml' })).toEqual([])
    expect(registrationShapeProblems({ ...base, since: '.github/workflows/q.yml' }).join()).toMatch(/bare workflow filename/)
    expect(registrationShapeProblems({ ...base, since: 3 }).join()).toMatch(/bare workflow filename/)
    expect(registrationShapeProblems({ ...base, reportedBy: 'check' })).toEqual([])
    expect(registrationShapeProblems({ name: 'X', workflow: 'w', paths: ['a/**'], reportedBy: 'check' }).join()).toMatch(
      /only recognised value is 'status'/,
    )
  })
})

// ── the trigger reader ──────────────────────────────────────────────────────

describe('parseWorkflowTriggers', () => {
  const events = (body: string) => {
    const t = parseWorkflowTriggers(body)
    if (!t.ok) throw new Error(t.reason)
    return [...(t.events ?? [])].sort()
  }
  it('reads a block map, ignoring nested keys (types:, branches:, inputs:)', () => {
    expect(events('on:\n  pull_request:\n    types: [opened]\n  merge_group:\n    types: [checks_requested]\n  workflow_call:\n    inputs:\n      sha:\n        type: string\njobs:\n  a:\n    runs-on: x\n')).toEqual([
      'merge_group',
      'pull_request',
      'workflow_call',
    ])
  })
  it('reads a flow map, a flow list, a block list and a plain scalar', () => {
    expect(events('on: { merge_group: { types: [checks_requested] } }\njobs:\n')).toEqual(['merge_group'])
    expect(events('on: { workflow_run: { workflows: ["Queue intake"], types: [completed] }, workflow_dispatch: }\n')).toEqual(['workflow_dispatch', 'workflow_run'])
    expect(events('on: [push, merge_group]\n')).toEqual(['merge_group', 'push'])
    expect(events('on:\n  - push\n  - "merge_group"\n')).toEqual(['merge_group', 'push'])
    expect(events('on: merge_group\n')).toEqual(['merge_group'])
    expect(events('"on":\n  merge_group:\n')).toEqual(['merge_group'])
  })
  it('a trigger in a comment or a run: heredoc is not a trigger', () => {
    expect(events('on:\n  push:\n  # merge_group:\njobs:\n  a:\n    steps:\n      - run: |\n          merge_group:\n')).toEqual(['push'])
  })
  it('fails closed: no `on:`, two of them, anchors, an unbalanced flow map', () => {
    expect(parseWorkflowTriggers('jobs:\n')).toMatchObject({ ok: false })
    expect(parseWorkflowTriggers('on:\n  push:\non:\n  merge_group:\n')).toMatchObject({ ok: false })
    expect(parseWorkflowTriggers('on:\n  <<: *base\n')).toMatchObject({ ok: false })
    expect(parseWorkflowTriggers('on: { merge_group: { types: [a]\njobs:\n')).toMatchObject({ ok: false })
  })
})

// ── Direction 9 ─────────────────────────────────────────────────────────────

describe('Direction 9: required check runs report on merge_group', () => {
  const ALWAYS = [{ name: 'Gate A', workflow: `${wfDir}/a.yml`, when: 'always' }]
  const wf = (on: string) => `on:\n${on}\njobs:\n  a:\n    name: Gate A\n    runs-on: ubuntu-latest\n`

  it('an always-check workflow without merge_group is an error naming it; with merge_group it is clean', () => {
    const bad = mergeGroupReportingProblems(ALWAYS, new Map([[`${wfDir}/a.yml`, wf('  pull_request:')]]))
    expect(bad).toHaveLength(1)
    expect(bad[0]).toContain('"Gate A"')
    expect(bad[0]).toContain('a.yml')
    expect(mergeGroupReportingProblems(ALWAYS, new Map([[`${wfDir}/a.yml`, wf('  pull_request:\n  merge_group:\n    types: [checks_requested]')]]))).toEqual([])
  })

  it('a registration without reportedBy is still a check (the helper normalises it, no raw comparison)', () => {
    expect(ALWAYS[0]).not.toHaveProperty('reportedBy')
    expect(mergeGroupReportingProblems(ALWAYS, new Map([[`${wfDir}/a.yml`, wf('  push:')]]))).toHaveLength(1)
  })

  it('REAL static-guards.yml without merge_group => an error naming Static guards', () => {
    const mutated = withFile('static-guards.yml', dropMergeGroup)
    const out = mergeGroupReportingProblems(EXPECTED_CHECKS, mutated)
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('"Static guards"')
  })

  it('REAL checks.yml without merge_group => an error naming Typecheck + Vitest', () => {
    const mutated = withFile('checks.yml', dropMergeGroup)
    const out = mergeGroupReportingProblems(EXPECTED_CHECKS, mutated)
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('"Typecheck + Vitest"')
  })

  it('REAL queue-gate.yml without merge_group => an error naming Queue gate', () => {
    const out = mergeGroupReportingProblems(EXPECTED_CHECKS, withFile('queue-gate.yml', dropMergeGroup))
    expect(out.join()).toContain('"Queue gate"')
  })

  it('an unreadable `on:` is an error, never a pass', () => {
    const out = mergeGroupReportingProblems(ALWAYS, new Map([[`${wfDir}/a.yml`, 'on:\n  <<: *x\njobs:\n']]))
    expect(out.join()).toMatch(/cannot read its triggers/)
  })

  it('pipeline-guards.yml (status producer, no merge_group) raises nothing', () => {
    const t = parseWorkflowTriggers(real.get(`${wfDir}/pipeline-guards.yml`)!)
    expect(t.ok && t.events?.has('merge_group')).toBe(false)
    expect(mergeGroupReportingProblems(EXPECTED_CHECKS, real).join()).not.toMatch(/pipeline-guards/)
  })

  it('status registrations: queue-guards.yml missing => error; not following Queue intake => error; intake without merge_group => error', () => {
    expect(mergeGroupReportingProblems(EXPECTED_CHECKS, without('queue-guards.yml')).join()).toMatch(/queue-guards\.yml is missing/)
    expect(mergeGroupReportingProblems(EXPECTED_CHECKS, without('queue-intake.yml')).join()).toMatch(/queue-intake\.yml is missing/)
    const wrongTarget = withFile('queue-guards.yml', (b) => b.replace('workflows: ["Queue intake"]', 'workflows: ["Something else"]'))
    expect(mergeGroupReportingProblems(EXPECTED_CHECKS, wrongTarget).join()).toMatch(/workflow_run.*Queue intake/)
    const noRun = withFile('queue-guards.yml', (b) => b.replace(/^on: .*$/m, 'on: { push: }'))
    expect(mergeGroupReportingProblems(EXPECTED_CHECKS, noRun).join()).toMatch(/workflow_run/)
    const noMg = withFile('queue-intake.yml', (b) => b.replace('on: { merge_group:', 'on: { push:'))
    expect(mergeGroupReportingProblems(EXPECTED_CHECKS, noMg).join()).toMatch(/queue-intake\.yml must trigger on `merge_group`/)
  })

  it('a since: file that does not exist is an error', () => {
    expect(mergeGroupReportingProblems(EXPECTED_CHECKS, without('queue-gate.yml')).join()).toMatch(/since: 'queue-gate\.yml'/)
  })

  it('is inert while the queue is not part of the repo', () => {
    expect(queueModeActive(ALWAYS, new Map([[`${wfDir}/a.yml`, wf('  pull_request:')]]))).toBe(false)
    expect(queueModeActive([...ALWAYS, { name: 'Q', workflow: `${wfDir}/queue-gate.yml`, when: 'always' }], new Map())).toBe(true)
    expect(queueModeActive(ALWAYS, new Map([[`${wfDir}/queue-intake.yml`, 'on:\n']]))).toBe(true)
  })
})

// ── Direction 10 ────────────────────────────────────────────────────────────

describe('Direction 10: status writers are limited', () => {
  const wf = (perm: string) => `on:\n  push:\npermissions:\n${perm}\njobs:\n  a:\n    runs-on: ubuntu-latest\n`
  it('a third workflow with statuses: write is an error naming it', () => {
    const out = statusWriterProblems(withFile('static-guards.yml', (b) => b.replace(/^jobs:\n/m, 'permissions:\n  statuses: write\njobs:\n')))
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('static-guards.yml')
  })
  it('permissions: write-all, in either spelling, is an error; flow spelling too', () => {
    expect(statusWriterProblems(new Map([['.github/workflows/x.yml', 'on: push\npermissions: write-all\njobs:\n']]))).toHaveLength(1)
    expect(statusWriterProblems(new Map([['.github/workflows/x.yml', wf('  contents: read\n  statuses: "write"')]]))).toHaveLength(1)
    expect(statusWriterProblems(new Map([['.github/workflows/x.yml', 'on: push\npermissions: { contents: read, statuses: write }\njobs:\n']]))).toHaveLength(1)
  })
  it('statuses: read, a comment, and the two allowed workflows are fine', () => {
    expect(statusWriterProblems(new Map([['.github/workflows/x.yml', wf('  statuses: read\n  # statuses: write')]]))).toEqual([])
    expect(statusWriterProblems(new Map([['.github/workflows/pipeline-guards.yml', wf('  statuses: write')]]))).toEqual([])
    expect(statusWriterProblems(new Map([['.github/workflows/queue-guards.yml', 'on: push\npermissions: { statuses: write }\njobs:\n']]))).toEqual([])
  })
  it('the real pipeline-guards.yml and queue-guards.yml do hold statuses: write (the tripwire is not vacuous)', () => {
    const strict = statusWriterProblems(real, [])
    expect(strict.join()).toContain('pipeline-guards.yml')
    expect(strict.join()).toContain('queue-guards.yml')
    expect(strict).toHaveLength(2)
  })
})

// ── Direction 11 ────────────────────────────────────────────────────────────

describe('Direction 11: nothing unaggregated runs on merge_group', () => {
  const UNAGGREGATED = (b: string) => `${b.trimEnd()}\n  stray:\n    name: Stray check\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n`

  it('a fixture workflow adding an un-aggregated merge_group job => error naming it', () => {
    const out = mergeGroupJobProblems(withFile('static-guards.yml', UNAGGREGATED), REQUIRED, NON_GATING_JOBS)
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('"Stray check"')
    expect(out[0]).toContain('static-guards.yml')
  })

  it('the same job on a workflow that does not run on merge_group is not Direction 11\'s business', () => {
    const out = mergeGroupJobProblems(
      new Map([['.github/workflows/p.yml', 'on:\n  pull_request:\njobs:\n  s:\n    name: Stray\n    runs-on: x\n']]),
      REQUIRED,
      NON_GATING_JOBS,
    )
    expect(out).toEqual([])
  })

  it('a job aggregated by a required job (its needs, one level or two) is accepted; an un-needed one is not', () => {
    const wf = (needs: string) =>
      `on:\n  merge_group:\njobs:\n  leaf:\n    runs-on: x\n  mid:\n    needs: leaf\n    runs-on: x\n  agg:\n    name: Queue gate\n    needs: ${needs}\n    runs-on: x\n`
    const run = (needs: string) => mergeGroupJobProblems(new Map([['.github/workflows/w.yml', wf(needs)]]), REQUIRED, new Map())
    expect(run('[mid]')).toEqual([])
    expect(run('mid')).toEqual([])
    expect(run('[]').join()).toMatch(/"leaf"[\s\S]*"mid"|"mid"[\s\S]*"leaf"/)
  })

  it('a block-list needs works too', () => {
    const body = 'on:\n  merge_group:\njobs:\n  a:\n    runs-on: x\n  agg:\n    name: Queue gate\n    needs:\n      - a\n    runs-on: x\n'
    expect(mergeGroupJobProblems(new Map([['.github/workflows/w.yml', body]]), REQUIRED, new Map())).toEqual([])
  })

  it('a NON_GATING_JOBS leg counts only in a workflow that has a required job', () => {
    const body = 'on:\n  merge_group:\njobs:\n  a:\n    name: Leg\n    runs-on: x\n  b:\n    name: Static guards\n    runs-on: x\n'
    const legs = new Map([['w.yml:Leg', 'a reason']])
    expect(mergeGroupJobProblems(new Map([['.github/workflows/w.yml', body]]), REQUIRED, legs)).toEqual([])
    expect(mergeGroupJobProblems(new Map([['.github/workflows/w.yml', body.replace('Static guards', 'Other')]]), REQUIRED, legs).join()).toContain('"Leg"')
  })

  it('Queue intake is accepted in queue-intake.yml only', () => {
    expect(mergeGroupJobProblems(new Map([[`${wfDir}/queue-intake.yml`, real.get(`${wfDir}/queue-intake.yml`)!]]), REQUIRED, NON_GATING_JOBS)).toEqual([])
    const elsewhere = real.get(`${wfDir}/queue-intake.yml`)!
    expect(mergeGroupJobProblems(new Map([[`${wfDir}/other.yml`, elsewhere]]), REQUIRED, NON_GATING_JOBS).join()).toContain('"Queue intake"')
  })

  it('Queue sweep is accepted in queue-sweep.yml only, and a NON_GATING_JOBS entry alone does not excuse it (no required job in that file)', () => {
    // Failure caught: the sweep's own file reddening lint:checks (Direction 11), or the exemption leaking to any file named like it.
    const sweep = real.get(`${wfDir}/queue-sweep.yml`)!
    expect(mergeGroupJobProblems(new Map([[`${wfDir}/queue-sweep.yml`, sweep]]), REQUIRED, NON_GATING_JOBS)).toEqual([])
    const elsewhere = new Map([[`${wfDir}/other.yml`, sweep]])
    expect(mergeGroupJobProblems(elsewhere, REQUIRED, NON_GATING_JOBS).join()).toContain('"Queue sweep"')
    expect(mergeGroupJobProblems(elsewhere, REQUIRED, new Map([['other.yml:Queue sweep', 'a reason']])).join()).toContain('"Queue sweep"')
  })

  it('REAL queue-gate.yml: dropping a job from gate\'s needs, or Queue gate from the required list, is an error', () => {
    const noWebkit = withFile('queue-gate.yml', (b) => b.replace('needs: [decide, replay, embed, webkit, e2e]', 'needs: [decide, replay, embed, e2e]'))
    expect(mergeGroupJobProblems(noWebkit, REQUIRED, new Map()).join()).toContain('"webkit"')
    const notRequired = REQUIRED.filter((n) => n !== 'Queue gate')
    expect(mergeGroupJobProblems(real, notRequired, NON_GATING_JOBS).join()).toContain('"Queue gate"')
    expect(requiredChecksProblems(notRequired).join()).toMatch(/does not list "Queue gate"/)
    expect(requiredChecksProblems(null).join()).toMatch(/could not be read/)
  })

  it('a callee that grows its own merge_group trigger is caught (its jobs are neither required nor aggregated)', () => {
    const mutated = withFile('embed-probe.yml', (b) => b.replace(/^on:\n/m, 'on:\n  merge_group:\n    types: [checks_requested]\n'))
    const out = mergeGroupJobProblems(mutated, REQUIRED, NON_GATING_JOBS)
    expect(out.join()).toContain('embed-probe.yml')
  })

  it('an unreadable needs: fails closed', () => {
    const body = 'on:\n  merge_group:\njobs:\n  agg:\n    name: Queue gate\n    needs: { a: b }\n    runs-on: x\n'
    expect(mergeGroupJobProblems(new Map([['.github/workflows/w.yml', body]]), REQUIRED, new Map()).join()).toMatch(/needs:` that cannot be read/)
  })
})

describe('readRequiredChecks', () => {
  it('reads the flow list and the block list; refuses anything else', () => {
    expect(readRequiredChecks('ci:\n  required_checks: ["A b", \'C\', D]  # x\n  other: 1\n')).toEqual(['A b', 'C', 'D'])
    expect(readRequiredChecks('ci:\n  required_checks:\n    - A\n    - "B c"\n  e2e: x\n')).toEqual(['A', 'B c'])
    expect(readRequiredChecks('ci:\n  other: 1\n')).toBeNull()
    expect(readRequiredChecks('ci:\n  required_checks: A\n')).toBeNull()
    expect(readRequiredChecks('a:\n  required_checks: [A]\nb:\n  required_checks: [B]\n')).toBeNull()
  })
})

// ── Direction 12 ────────────────────────────────────────────────────────────

describe('Direction 12: trusted inputs of Queue gate', () => {
  const TRUSTED = 'ref: ${{ inputs.head && github.sha || github.event.repository.default_branch }}'
  const swapTrusted = (to: string) => (b: string) => b.split(TRUSTED).join(to)

  it('(a) queue-gate.yml given a workflow_dispatch trigger => error', () => {
    const out = queueGateTrustProblems(withFile('queue-gate.yml', (b) => b.replace(/^on:\n/m, 'on:\n  workflow_dispatch:\n')))
    expect(out.join()).toMatch(/workflow_dispatch/)
  })

  it('(a) a second workflow with a job named exactly Queue gate => error naming it; the acceptance job is not', () => {
    expect(queueGateTrustProblems(real)).toEqual([])
    expect(parseWorkflowJobs(real.get(`${wfDir}/queue-gate-acceptance.yml`)!).jobs.map((j: { key: string; name: string | null }) => j.name ?? j.key)).toEqual(['Acceptance', 'Acceptance / probe queue tips'])
    const out = queueGateTrustProblems(withFile('static-guards.yml', (b) => `${b.trimEnd()}\n  imposter:\n    name: Queue gate\n    runs-on: x\n`))
    expect(out.join()).toMatch(/static-guards\.yml job "imposter" is named exactly "Queue gate"/)
    const keyed = queueGateTrustProblems(withFile('static-guards.yml', (b) => `${b.trimEnd()}\n  Queue gate:\n    runs-on: x\n`))
    expect(keyed.join()).toMatch(/static-guards\.yml/)
  })

  it('(b) the real shape is accepted, and so is the bare default branch', () => {
    expect(real.get(`${wfDir}/queue-gate.yml`)).toContain(TRUSTED)
    expect(queueGateTrustProblems(withFile('queue-gate.yml', swapTrusted('ref: ${{ github.event.repository.default_branch }}')))).toEqual([])
  })

  it.each([
    ['github.sha', 'ref: ${{ github.sha }}'],
    ['inputs.sha', 'ref: ${{ inputs.sha }}'],
    ['merge_group.head_sha alone', 'ref: ${{ github.event.merge_group.head_sha }}'],
    ['the head or default branch the wrong way round', 'ref: ${{ github.event.repository.default_branch && github.sha }}'],
    ['github.sha when inputs.head is empty', 'ref: ${{ inputs.head && github.event.repository.default_branch || github.sha }}'],
    ['a literal branch', 'ref: main'],
    ['no ref at all', 'fetch-depth: 1'],
  ])('(b) a decide/gate script checkout whose ref is %s => error naming both jobs', (_label, replacement) => {
    const out = queueGateTrustProblems(withFile('queue-gate.yml', swapTrusted(replacement)))
    expect(out.join()).toMatch(/job "decide"/)
    expect(out.join()).toMatch(/job "gate"/)
  })

  it('(b) only one of the two jobs changed => only that job named', () => {
    const onlyGate = withFile('queue-gate.yml', (b) => {
      const at = b.indexOf('name: Check out the verdict scripts')
      return b.slice(0, at) + b.slice(at).replace(TRUSTED, 'ref: ${{ github.event.merge_group.head_sha }}')
    })
    const out = queueGateTrustProblems(onlyGate)
    expect(out.join()).toMatch(/job "gate"/)
    expect(out.join()).not.toMatch(/job "decide"/)
  })

  it('(b) gate checking out the whole tree (no sparse-checkout) => error; decide may check out the commit under test as data', () => {
    const wholeTree = withFile('queue-gate.yml', (b) => {
      const at = b.indexOf('name: Check out the verdict scripts')
      return b.slice(0, at) + b.slice(at).replace(/ {10}sparse-checkout: \|\n(?: {12}.*\n)+/, '')
    })
    expect(queueGateTrustProblems(wholeTree).join()).toMatch(/job "gate" step .* checks out the whole tree/)
    // the real decide job already has such a data checkout, and passes
    expect(real.get(`${wfDir}/queue-gate.yml`)).toContain('name: Check out the commit under test')
    expect(queueGateTrustProblems(real)).toEqual([])
  })

  it('(b) steps that cannot be read fail closed', () => {
    const flowSteps = withFile('queue-gate.yml', (b) => b.replace(/(\n {2}gate:[\s\S]*?\n {4}steps:\n)/, '$1      - { run: echo hi }\n'))
    expect(queueGateTrustProblems(flowSteps).join()).toMatch(/steps cannot be read/)
  })

  it('(c) the webkit .base-classifier ref changed to inputs.sha => error naming the step', () => {
    const out = queueGateTrustProblems(
      withFile('datetime-webkit.yml', (b) =>
        b.replace('ref: ${{ github.event.pull_request.base.sha }}\n          path: .base-classifier', 'ref: ${{ inputs.sha }}\n          path: .base-classifier'),
      ),
    )
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('datetime-webkit.yml')
    expect(out[0]).toContain('.base-classifier')
    expect(out[0]).toContain('inputs.sha')
  })

  it('(c) the base-classifier checkout deleted => error; the head-lock checkout stays free', () => {
    const gone = withFile('datetime-webkit.yml', (b) => b.replace('path: .base-classifier', 'path: .renamed'))
    expect(queueGateTrustProblems(gone).join()).toMatch(/\.base-classifier/)
    const headLock = withFile('datetime-webkit.yml', (b) => b.replace('ref: ${{ github.event.pull_request.head.sha }}', 'ref: ${{ inputs.sha }}'))
    expect(queueGateTrustProblems(headLock)).toEqual([])
  })

  it('(c) compared with the default branch\'s copy: any base-sha checkout there must survive in every called workflow', () => {
    const base = new Map(real)
    base.set(`${wfDir}/e2e.yml`, real.get(`${wfDir}/e2e.yml`)!.replace('ref: ${{ inputs.sha }}', 'ref: ${{ github.event.pull_request.base.sha }}'))
    const out = queueGateTrustProblems(real, { baseBodies: base })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatch(/e2e\.yml step ".*" checked out `github\.event\.pull_request\.base\.sha` on the default branch and no longer does/)
    expect(queueGateTrustProblems(real, { baseBodies: real })).toEqual([])
    // a workflow new on this branch has no default-branch copy, and is simply not compared
    expect(queueGateTrustProblems(real, { baseBodies: new Map() })).toEqual([])
  })

  it('queue-gate.yml missing while other queue files exist => error', () => {
    expect(queueGateTrustProblems(without('queue-gate.yml')).join()).toMatch(/queue-gate\.yml is missing/)
  })
})

// ── Direction 12d ───────────────────────────────────────────────────────────

describe('Direction 12d: the queue sweep holds the only cancel token', () => {
  const SWEEP = 'queue-sweep.yml'
  const run = (edit: (b: string) => string) => queueSweepTrustProblems(withFile(SWEEP, edit))

  it('the real queue-sweep.yml is clean, and so is the repo-wide actions: write tripwire (it is not vacuous)', () => {
    expect(queueSweepTrustProblems(real)).toEqual([])
    expect(actionsWriterProblems(real)).toEqual([])
    const strict = actionsWriterProblems(real, [])
    expect(strict.join()).toContain('queue-sweep.yml')
    expect(strict.join()).toContain('prod-smoke.yml')
    expect(strict).toHaveLength(2)
  })

  it.each([
    ['the event check dropped from the if', (b: string) => b.replace("github.event_name == 'merge_group' && ", ''), /exactly `if:/],
    ["a truthy-string variant (|| 'on')", (b: string) => b.replace("vars.QUEUE_SWEEP == 'dry' || vars.QUEUE_SWEEP == 'on'", "vars.QUEUE_SWEEP == 'dry' || 'on'"), /exactly `if:/],
    ['the if removed', (b: string) => b.replace(/ {4}if: .*\n/, ''), /exactly `if:/],
    ['a pull_request trigger added', (b: string) => b.replace('on: { merge_group: { types: [checks_requested] } }', 'on: { merge_group: { types: [checks_requested] }, pull_request: {} }'), /`merge_group` only/],
    ['a workflow_dispatch trigger added', (b: string) => b.replace('on: { merge_group: { types: [checks_requested] } }', 'on: { merge_group: { types: [checks_requested] }, workflow_dispatch: {} }'), /`merge_group` only/],
    ['a second job added', (b: string) => `${b.trimEnd()}\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n`, /exactly one job/],
    ['an extra job permission', (b: string) => b.replace('      actions: write\n', '      actions: write\n      statuses: write\n'), /permissions must be exactly/],
    ['the pull-requests read dropped', (b: string) => b.replace('      pull-requests: read\n', ''), /permissions must be exactly/],
    ['the checks read dropped (the recurrence lookup is denied silently)', (b: string) => b.replace('      checks: read\n', ''), /permissions must be exactly/],
    ['workflow-level contents: write', (b: string) => b.replace('permissions: { contents: read }', 'permissions: { contents: write }'), /workflow-level permissions/],
    ['a checkout ref of the queue commit (github.sha)', (b: string) => b.replace('ref: ${{ github.event.repository.default_branch }}', 'ref: ${{ github.sha }}'), /must be a sparse checkout/],
    ['a checkout with no ref', (b: string) => b.replace('          ref: ${{ github.event.repository.default_branch }}\n', ''), /must be a sparse checkout/],
    ['a checkout that is not sparse', (b: string) => b.replace(/ {10}sparse-checkout: \|\n(?: {12}.*\n)+/, ''), /must be a sparse checkout/],
    ['persisted credentials', (b: string) => b.replace('persist-credentials: false', 'persist-credentials: true'), /must be a sparse checkout/],
    ['a long timeout', (b: string) => b.replace('timeout-minutes: 5', 'timeout-minutes: 30'), /timeout-minutes/],
    ['continue-on-error removed from the sweep step', (b: string) => b.replace(/( {8}continue-on-error: true\n)(?![\s\S]*continue-on-error)/, ''), /continue-on-error: true/],
    ['continue-on-error removed from the checkout (a failed checkout reddens the job)', (b: string) => b.replace(/ {8}continue-on-error: true\n(?= {8}uses: actions\/checkout)/, ''), /checkout too/],
    ['the target variable not passed', (b: string) => b.replace('          QUEUE_SWEEP_TARGET: ${{ vars.QUEUE_SWEEP_TARGET }}\n', ''), /QUEUE_SWEEP_TARGET/],
    ['OWN_SHA taken from the PR head instead of the group', (b: string) => b.replace('github.event.merge_group.head_sha', 'github.event.pull_request.head.sha'), /OWN_SHA/],
  ])('%s => a named error (a write job reachable from a PR event, or running scripts the queue commit controls)', (_label, edit, message) => {
    const out = run(edit)
    expect(out.length).toBeGreaterThan(0)
    expect(out.join('\n')).toMatch(message)
    expect(out.every((p) => p.startsWith('Direction 12d:'))).toBe(true)
  })

  it('queue-gate.yml needing the sweep job, or calling queue-sweep.yml with uses:, is an error (a sweeper failure must not redden a required check)', () => {
    const needed = withFile('queue-gate.yml', (b) => b.replace('needs: [decide, replay, embed, webkit, e2e]', 'needs: [decide, replay, embed, webkit, e2e, sweep]'))
    expect(queueSweepTrustProblems(needed).join()).toContain('aggregated by queue-gate.yml')
    const called = withFile('queue-gate.yml', (b) => `${b.trimEnd()}\n  sweeper:\n    uses: ./.github/workflows/queue-sweep.yml\n`)
    expect(queueSweepTrustProblems(called).join()).toContain('is called by')
  })

  it.each(['queue-gate.yml', 'checks.yml'])('actions: write added to %s => the tripwire names the file', (file) => {
    const out = actionsWriterProblems(withFile(file, (b) => b.replace(/^jobs:\n/m, 'permissions:\n  actions: write\njobs:\n')))
    expect(out).toHaveLength(1)
    expect(out[0]).toContain(file)
  })

  it('no queue-sweep.yml => nothing to pin', () => {
    expect(queueSweepTrustProblems(without(SWEEP))).toEqual([])
  })
})

// ── the script, end to end, on mutated copies of the real files ─────────────

describe('check-expected-checks.mjs fails on a mutated repo', () => {
  it('names Direction 9 when static-guards.yml loses merge_group (run in a scratch copy of the workflows)', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'lint-checks-queue-'))
    try {
      mkdirSync(join(dir, 'scripts/lib'), { recursive: true })
      mkdirSync(join(dir, '.github/workflows'), { recursive: true })
      mkdirSync(join(dir, '.claude'), { recursive: true })
      for (const f of ['scripts/check-expected-checks.mjs', 'scripts/lib/expected-checks-matchers.mjs', 'scripts/lib/expected-checks.mjs', '.claude/pipeline.yml']) {
        copyFileSync(f, join(dir, f))
      }
      for (const [rel, body] of real) {
        writeFileSync(join(dir, rel), rel.endsWith('static-guards.yml') ? dropMergeGroup(body) : body)
      }
      const r = spawnSync(process.execPath, ['scripts/check-expected-checks.mjs'], { cwd: dir, encoding: 'utf-8' })
      expect(r.status).toBe(1)
      expect(r.stdout + r.stderr).toMatch(/Direction 9: "Static guards"/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
