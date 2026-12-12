// The nightly "decide" steps of e2e.yml, checks.yml, tap-target-smoke.yml and embed-probe.yml used to skip whenever main had not
// moved. #1551 ("main is red: E2E") stayed open 10-20 -> 10-28 while every nightly printed "main has not moved"
// and went green: a quiet red main was invisible. The rule now: a SCHEDULED run skips ONLY when the commit lookup
// succeeded and said 0, AND the open-issue lookup for that workflow's broken-main label succeeded and said 0.
// Any lookup error runs the suite (fail open).
//
// Each workflow's decide `run:` script is extracted from the YAML and executed under bash with stub `gh` and
// `date` binaries on PATH (the real script uses GNU `date -d`, which macOS lacks), so this tests the shipped text,
// not a copy of it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

const ROOT = process.cwd()
const load = (file: string) => parseYaml(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')) as any

interface Wf {
  file: string
  label: string
  /** a non-schedule event on which the decide step answers run=true without any lookup */
  otherEvents: string[]
}
const WORKFLOWS: Wf[] = [
  { file: 'e2e.yml', label: 'broken-main:e2e', otherEvents: ['pull_request', 'workflow_dispatch'] },
  { file: 'checks.yml', label: 'broken-main:checks', otherEvents: ['workflow_dispatch'] },
  { file: 'tap-target-smoke.yml', label: 'broken-main:tap-smoke', otherEvents: [] },
  { file: 'embed-probe.yml', label: 'broken-main:embed-probe', otherEvents: ['pull_request', 'workflow_dispatch'] },
]

function decideStep(file: string): { script: string; job: any; jobName: string } {
  const doc = load(file)
  for (const [jobName, job] of Object.entries<any>(doc.jobs)) {
    const step = (job.steps ?? []).find((s: any) => s.id === 'decide')
    if (step) return { script: String(step.run), job, jobName }
  }
  throw new Error(`${file}: no step with id: decide`)
}

let work: string
let binDir: string
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'nightly-decide-'))
  binDir = join(work, 'bin')
  mkdirSync(binDir)
  // gh: logs its argv, then answers per endpoint from STUB_* env. "error" = exit 1 like an API failure.
  writeFileSync(
    join(binDir, 'gh'),
    `#!/bin/bash
echo "$*" >> "$STUB_LOG"
case "$*" in
  *"/commits?"*) [ "$STUB_COMMITS" = error ] && { echo "gh: HTTP 500" >&2; exit 1; }; echo "$STUB_COMMITS" ;;
  *"/issues?"*) [ "$STUB_ISSUES" = error ] && { echo "gh: HTTP 403" >&2; exit 1; }; echo "$STUB_ISSUES" ;;
  *"/pulls/"*) [ "$STUB_FILES" = error ] && { echo "gh: HTTP 500" >&2; exit 1; }; printf '%s\\n' "$STUB_FILES" ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`,
  )
  writeFileSync(join(binDir, 'date'), '#!/bin/bash\necho 2026-10-28T00:00:00Z\n')
  chmodSync(join(binDir, 'gh'), 0o755)
  chmodSync(join(binDir, 'date'), 0o755)
  // checks.yml's PR path runs `node .base-classifier/scripts/ci-docs-only.mjs` from the cwd; the real classifier.
  symlinkSync(ROOT, join(work, '.base-classifier'))
})
afterAll(() => rmSync(work, { recursive: true, force: true }))

interface Run {
  output: string
  calls: string[]
  status: number | null
  stdout: string
}
let seq = 0
function runDecide(file: string, env: Record<string, string>): Run {
  const { script } = decideStep(file)
  const id = ++seq
  const out = join(work, `out-${id}`)
  const log = join(work, `log-${id}`)
  writeFileSync(out, '')
  writeFileSync(log, '')
  const r = spawnSync('bash', ['-c', script], {
    cwd: work,
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: process.env.HOME ?? work,
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: join(work, `summary-${id}`),
      REPO: 'acme/widgets',
      GH_TOKEN: 'stub',
      STUB_LOG: log,
      ...env,
    } as unknown as NodeJS.ProcessEnv,
  })
  return {
    output: readFileSync(out, 'utf8').trim(),
    calls: readFileSync(log, 'utf8').split('\n').filter(Boolean),
    status: r.status,
    stdout: r.stdout + r.stderr,
  }
}

// Scheduled truth table. commits: "0" = main has not moved, "1" = it moved. issues: "0" = none open, "1" = one open.
const TABLE: Array<{ name: string; commits: string; issues: string; run: boolean }> = [
  { name: 'main quiet, no open issue -> skip', commits: '0', issues: '0', run: false },
  { name: 'main quiet, broken-main issue open -> run', commits: '0', issues: '1', run: true },
  { name: 'main moved, no open issue -> run', commits: '1', issues: '0', run: true },
  { name: 'main moved, issue open -> run', commits: '1', issues: '1', run: true },
  { name: 'commits API error -> run (fail open)', commits: 'error', issues: '0', run: true },
  { name: 'commits API error, issue open -> run', commits: 'error', issues: '1', run: true },
  { name: 'issues API error, main quiet -> run (fail open)', commits: '0', issues: 'error', run: true },
  { name: 'issues API error, main moved -> run', commits: '1', issues: 'error', run: true },
  { name: 'both APIs error -> run', commits: 'error', issues: 'error', run: true },
]

describe.each(WORKFLOWS)('$file decide step: scheduled runs', ({ file, label }) => {
  it.each(TABLE)('$name', ({ commits, issues, run }) => {
    const r = runDecide(file, { EVENT: 'schedule', EVENT_NAME: 'schedule', STUB_COMMITS: commits, STUB_ISSUES: issues })
    expect(r.output, r.stdout).toBe(`run=${run}`)
    expect(r.status, r.stdout).toBe(0)
  })

  it(`asks for open issues labelled exactly ${label}`, () => {
    const r = runDecide(file, { EVENT: 'schedule', EVENT_NAME: 'schedule', STUB_COMMITS: '0', STUB_ISSUES: '0' })
    const issueCalls = r.calls.filter((c) => c.includes('/issues?'))
    expect(issueCalls).toEqual([`api repos/acme/widgets/issues?state=open&labels=${label}&per_page=1 --jq length`])
    // and it still asks for commits on main
    expect(r.calls.some((c) => c.includes('/commits?sha=main&since=2026-10-28T00:00:00Z'))).toBe(true)
  })

  it('decide job can read issues and keeps contents: read', () => {
    const { job } = decideStep(file)
    expect(job.permissions.contents).toBe('read')
    expect(['read', 'write']).toContain(job.permissions.issues)
  })
})

describe('non-schedule events are unchanged', () => {
  it.each(['pull_request', 'workflow_dispatch'])('e2e.yml: %s runs without any lookup', (event) => {
    const r = runDecide('e2e.yml', { EVENT: event, STUB_COMMITS: '0', STUB_ISSUES: '0' })
    expect(r.output).toBe('run=true')
    expect(r.calls).toEqual([])
  })

  it('e2e.yml keeps its run-e2e label gate on the decide job, skips drafts, runs when a labelled PR is marked ready and does NOT run on a push', () => {
    const { job } = decideStep('e2e.yml')
    const cond = String(job.if).replace(/\s+/g, ' ')
    expect(cond).toContain("github.event_name != 'pull_request'")
    expect(cond).toContain('!github.event.pull_request.draft && (')
    expect(cond).toContain("github.event.action == 'labeled' && github.event.label.name == 'run-e2e'")
    expect(cond).toContain("github.event.action == 'ready_for_review' && contains(github.event.pull_request.labels.*.name, 'run-e2e')")
    expect(cond).not.toContain('synchronize')
  })

  it('e2e.yml: the concurrency group is the decide gate\'s PR arm negated, except converted_to_draft (a PR going back to draft) and a push to a labelled ready PR (a stale head), which take the real group to cancel a running suite (truth table: workflow-label-gates.test.ts)', () => {
    const doc = load('e2e.yml')
    const nows = (x: unknown) => String(x).replace(/\s+/g, '')
    const prArm = nows(decideStep('e2e.yml').job.if).split("github.event_name!='pull_request'||")[1]
    expect(prArm).toBeTruthy()
    // The group's arm = the decide arm plus `synchronize`: a push skips decide but still reaches the real group.
    const readyArm = "(github.event.action=='ready_for_review'&&contains(github.event.pull_request.labels.*.name,'run-e2e'))"
    expect(prArm).toContain(readyArm)
    const groupArm = prArm.replace(readyArm, "((github.event.action=='synchronize'||github.event.action=='ready_for_review')&&contains(github.event.pull_request.labels.*.name,'run-e2e'))")
    expect(nows(doc.concurrency.group)).toBe(
      `\${{(github.event_name=='pull_request'&&github.event.action!='converted_to_draft'&&!${groupArm})&&format('e2e-noop-{0}',github.run_id)||format('e2e-{0}',github.ref)}}`,
    )
  })

  it.each(['pull_request', 'workflow_dispatch', 'push'])('embed-probe.yml: %s runs without any lookup', (event) => {
    const r = runDecide('embed-probe.yml', { EVENT: event, STUB_COMMITS: '0', STUB_ISSUES: '0' })
    expect(r.output).toBe('run=true')
    expect(r.calls).toEqual([])
  })

  it('checks.yml: workflow_dispatch runs without any lookup', () => {
    const r = runDecide('checks.yml', { EVENT_NAME: 'workflow_dispatch', STUB_COMMITS: '0', STUB_ISSUES: '0' })
    expect(r.output).toBe('run=true')
    expect(r.calls).toEqual([])
  })

  const pr = { EVENT_NAME: 'pull_request', PR_NUMBER: '7', CHANGED_FILES: '1' }
  const file = (filename: string) => JSON.stringify({ filename })
  it('checks.yml: docs-only PR -> run=false, and never touches the commit or issue lookups', () => {
    const r = runDecide('checks.yml', { ...pr, STUB_FILES: file('docs/notes.md'), STUB_COMMITS: '1', STUB_ISSUES: '1' })
    expect(r.output, r.stdout).toBe('run=false')
    expect(r.calls.every((c) => c.includes('/pulls/7/files'))).toBe(true)
  })

  it('checks.yml: code PR -> run=true', () => {
    const r = runDecide('checks.yml', { ...pr, STUB_FILES: file('lib/thing.ts'), STUB_COMMITS: '0', STUB_ISSUES: '0' })
    expect(r.output, r.stdout).toBe('run=true')
  })

  it('checks.yml: classifier / files-API error -> run=true (fail open)', () => {
    const r = runDecide('checks.yml', { ...pr, STUB_FILES: 'error' })
    expect(r.output, r.stdout).toBe('run=true')
  })

  it('tap-target-smoke.yml: decide job stays schedule-only; label and dispatch go through the measure job', () => {
    const doc = load('tap-target-smoke.yml')
    expect(String(doc.jobs.decide.if).trim()).toBe("github.event_name == 'schedule'")
    const cond = String(doc.jobs.measure.if).replace(/\s+/g, ' ')
    expect(cond).toContain("github.event_name == 'pull_request' && github.event.label.name == 'run-tap-smoke'")
    expect(cond).toContain("github.event_name == 'schedule' && needs.decide.outputs.run == 'true'")
    expect(cond).toContain("github.event_name == 'workflow_dispatch'")
  })
})
