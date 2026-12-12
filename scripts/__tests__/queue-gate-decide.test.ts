// Which gated checks a merge-queue commit owes (scripts/queue-gate-decide.mjs), plus the workflow-shape pins that keep the
// decision out of a queued PR's hands (Review Focus 7 and 8 of the merge-queue plan).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { decideQueueGate, runQueueGateDecide } from '../queue-gate-decide.mjs'

const none = { replay: false, embed: false, webkit: false, e2e: false }
const wf = (file: string) => parseYaml(readFileSync(`.github/workflows/${file}`, 'utf8')) as any

describe('decideQueueGate', () => {
  it('migration file ⇒ replay, no e2e', () => {
    expect(decideQueueGate({ files: ['supabase/migrations/20261110000000_x.sql'], memberLabels: [[]] })).toEqual({ ...none, replay: true, embed: true })
  })

  it('docs only ⇒ nothing', () => {
    expect(decideQueueGate({ files: ['docs/a.md'], memberLabels: [[]] })).toEqual(none)
  })

  it('unlabelled app change ⇒ no e2e (label only)', () => {
    expect(decideQueueGate({ files: ['app/(dashboard)/page.tsx'], memberLabels: [[], []] }).e2e).toBe(false)
  })

  it('a datetime change ⇒ webkit; an app/lib change ⇒ embed', () => {
    expect(decideQueueGate({ files: ['lib/datetime/pht-datetime.ts'], memberLabels: [[]] }).webkit).toBe(true)
    expect(decideQueueGate({ files: ['app/x/page.tsx'], memberLabels: [[]] }).embed).toBe(true)
  })

  it('a member with run-e2e ⇒ e2e even for docs', () => {
    expect(decideQueueGate({ files: ['docs/a.md'], memberLabels: [[], ['Run-E2E', 'x']] })).toEqual({ ...none, e2e: true })
  })

  it('members unreadable ⇒ e2e', () => {
    expect(decideQueueGate({ files: ['docs/a.md'], memberLabels: null }).e2e).toBe(true)
  })

  it('__ALL__ ⇒ replay, embed, webkit (e2e still by label)', () => {
    expect(decideQueueGate({ files: '__ALL__', memberLabels: [[]] })).toEqual({ replay: true, embed: true, webkit: true, e2e: false })
    expect(decideQueueGate({ files: ['docs/a.md', '__ALL__'], memberLabels: [['run-e2e']] })).toEqual({ replay: true, embed: true, webkit: true, e2e: true })
  })

  it('an unusable file list fails closed like __ALL__', () => {
    // @ts-expect-error — a caller bug must not read as "nothing changed"
    expect(decideQueueGate({ files: undefined, memberLabels: [[]] })).toEqual({ replay: true, embed: true, webkit: true, e2e: false })
  })
})

describe('runQueueGateDecide', () => {
  const sha = 'a'.repeat(40)
  it('merge_group: labels come from the manifest members; an unreadable label list reads as unreadable members', () => {
    const base = { mode: 'merge_group' as const, changedFiles: () => ['docs/a.md'], members: () => ({ ok: true, members: [{ pr: 1, head: sha }, { pr: 2, head: sha }] }) }
    expect(runQueueGateDecide({ ...base, labelsOf: (pr: number) => (pr === 2 ? ['run-e2e'] : []) }).decision).toEqual({ ...none, e2e: true })
    expect(runQueueGateDecide({ ...base, labelsOf: () => [] }).decision).toEqual(none)
    expect(runQueueGateDecide({ ...base, labelsOf: (pr: number) => (pr === 2 ? null : []) }).decision.e2e).toBe(true)
  })

  it('merge_group: manifest unreadable ⇒ e2e and no members output', () => {
    const r = runQueueGateDecide({ mode: 'merge_group', changedFiles: () => ['docs/a.md'], members: () => ({ ok: false, reason: 'stale' }), labelsOf: () => [] })
    expect(r.decision.e2e).toBe(true)
    expect(r.members).toBeNull()
  })

  it('acceptance: force_all runs replay/embed/webkit without reading the diff; e2e is the input', () => {
    const r = runQueueGateDecide({
      mode: 'acceptance',
      changedFiles: () => {
        throw new Error('must not diff')
      },
      members: () => ({ ok: true, members: [] }),
      labelsOf: () => null,
      acceptance: { members: [], e2e: false, forceAll: true },
    })
    expect(r.decision).toEqual({ replay: true, embed: true, webkit: true, e2e: false })
    expect(r.members).toEqual([])
  })

  it('acceptance without force_all decides from the diff; the e2e input decides e2e', () => {
    const r = runQueueGateDecide({ mode: 'acceptance', changedFiles: () => ['docs/a.md'], members: () => ({ ok: true, members: [] }), labelsOf: () => null, acceptance: { e2e: true } })
    expect(r.decision).toEqual({ ...none, e2e: true })
  })
})

describe('workflow shape', () => {
  it('queue-gate.yml has no workflow_dispatch; the acceptance job is never named "Queue gate"', () => {
    const gate = wf('queue-gate.yml')
    expect(Object.keys(gate.on).sort()).toEqual(['merge_group', 'pull_request', 'workflow_call'])
    expect(gate.on.pull_request.types).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review'])
    expect(gate.on.pull_request.paths).toBeUndefined() // unconditional
    expect(gate.on.merge_group.types).toEqual(['checks_requested'])
    expect(Object.keys(gate.on.workflow_call.inputs).sort()).toEqual(['base', 'e2e', 'force_all', 'head', 'members'])
    // exactly one job carries the required name, and it aggregates everything even when a dependency was skipped
    const named = Object.entries(gate.jobs).filter(([, j]: any) => (j.name ?? '') === 'Queue gate')
    expect(named.map(([k]) => k)).toEqual(['gate'])
    expect(gate.jobs.gate.if).toMatch(/always\(\)/)
    expect(gate.jobs.gate.needs).toEqual(['decide', 'replay', 'embed', 'webkit', 'e2e'])

    const acc = wf('queue-gate-acceptance.yml')
    expect(Object.keys(acc.on).sort()).toEqual(['pull_request', 'workflow_dispatch'])
    expect(acc.on.pull_request.types).toEqual(['labeled'])
    expect(acc.if ?? '').not.toContain('Queue gate')
    expect(Object.keys(acc.jobs)).toEqual(['acceptance', 'probe'])
    expect(acc.jobs.acceptance.name).not.toBe('Queue gate')
    expect(acc.jobs.acceptance.uses).toBe('./.github/workflows/queue-gate.yml')
    expect(acc.jobs.acceptance.if).toContain('queue-acceptance')
    expect(acc.jobs.acceptance.with.force_all).toContain("github.event_name == 'pull_request'")
    // R2-F2: the probe runs the real pull_request verdict read under a contents:read token, never under the required name
    const probe = acc.jobs.probe
    expect(probe.name).not.toBe('Queue gate')
    expect(probe.if).toContain('queue-acceptance')
    expect(probe.permissions).toEqual({ contents: 'read' })
    const run = probe.steps.find((s: any) => s.run)
    expect(run.run).toBe('node scripts/queue-gate-verdict.mjs')
    expect(run.env.MODE).toBe('pull_request')
    expect(run.env.PR_HEAD_SHA).toBe('${{ inputs.head || github.event.pull_request.head.sha }}')
  })

  it('the owed jobs call their workflow with the tested sha and pass no secrets (lint:runner-policy: managed-runner callees get none)', () => {
    const gate = wf('queue-gate.yml')
    const callee: Record<string, string> = { replay: 'migration-replay', embed: 'embed-probe', webkit: 'datetime-webkit', e2e: 'e2e' }
    for (const [job, file] of Object.entries(callee)) {
      const j = gate.jobs[job]
      expect(j.uses).toBe(`./.github/workflows/${file}.yml`)
      expect(j.with.sha).toBe('${{ inputs.head || github.event.merge_group.head_sha }}')
      expect(j.secrets).toBeUndefined()
      expect(j.if).toContain(`needs.decide.outputs.${job} == 'true'`)
      // each callee declares the input and reports the sha it tested
      const c = wf(`${file}.yml`)
      expect(c.on.workflow_call.inputs.sha).toMatchObject({ type: 'string', required: true })
      expect(Object.keys(c.on.workflow_call.outputs)).toEqual(['tested_sha'])
    }
    expect(gate.jobs.e2e.with.force).toBe(true)
  })

  it('datetime-webkit: the decision checkouts are unchanged; only the macOS run takes inputs.sha', () => {
    const w = wf('datetime-webkit.yml')
    const base = w.jobs.decide.steps.find((s: any) => s.with?.path === '.base-classifier')
    expect(base.with.ref).toBe('${{ github.event.pull_request.base.sha }}')
    expect(base.if).toBe("github.event_name == 'pull_request'")
    const head = w.jobs.decide.steps.find((s: any) => s.with?.path === '.head-lock')
    expect(head.with.ref).toBe('${{ github.event.pull_request.head.sha }}')
    expect(head.if).toBe("github.event_name == 'pull_request'")
    const reporter = w.jobs.parity.steps.find((s: any) => String(s.uses).startsWith('actions/checkout@'))
    expect(reporter.with.ref).toBeUndefined()
    const macos = w.jobs['parity-macos'].steps.find((s: any) => String(s.uses).startsWith('actions/checkout@'))
    expect(macos.with.ref).toBe('${{ inputs.sha }}')
  })

  it('decide and gate take their scripts from the default branch on merge_group, never from the queue commit', () => {
    const gate = wf('queue-gate.yml')
    const trusted = [
      gate.jobs.decide.steps.find((s: any) => s.with?.path === '.trusted'),
      gate.jobs.gate.steps.find((s: any) => String(s.uses).startsWith('actions/checkout@')),
    ]
    for (const step of trusted) {
      expect(step.with.ref).toBe('${{ inputs.head && github.sha || github.event.repository.default_branch }}')
      expect(step.with['sparse-checkout']).toMatch(/scripts\/lib\//)
      expect(step.with['persist-credentials']).toBe(false)
    }
    // the only checkout of the queue commit is data for the --git diff, and nothing runs a script from it
    const tested = gate.jobs.decide.steps.find((s: any) => s.with?.ref === '${{ inputs.head || github.event.merge_group.head_sha }}')
    expect(tested).toBeDefined()
    // decide: every node call goes through .trusted/. gate: its ONLY checkout is the trusted one, so its script is too.
    expect(JSON.stringify(gate.jobs.decide.steps.map((x: any) => x.run ?? ""))).not.toMatch(/node scripts\//)
    expect(gate.jobs.gate.steps.filter((x: any) => String(x.uses).startsWith("actions/checkout@"))).toHaveLength(1)
    expect(gate.jobs.decide.steps.at(-1).run).toContain('node .trusted/scripts/queue-gate-decide.mjs')
  })
})
