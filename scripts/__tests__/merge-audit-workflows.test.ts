import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

// merge-audit-selftest.yml proves the audit can READ a merged PR — but only if it runs with
// the audit job's own token and env. It declares them separately (a reusable-workflow call
// would inherit the CALLER's permissions and so mask a block deleted from the audit), so
// this holds the two in step and pins the reads the audit needs. Root cause of the weeks of
// skipped audits (#1416): the audit job had no permissions block, and this repo's default
// token cannot read pull requests.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const wf = (f: string): any => parseYaml(fs.readFileSync(`.github/workflows/${f}`, 'utf8'))
const audit = wf('merge-audit.yml').jobs.audit
const selftest = wf('merge-audit-selftest.yml').jobs.selftest
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const runStep = (job: any) => job.steps.find((s: any) => String(s.run ?? '').includes('scripts/audit-merged-pr.mjs'))

describe('merge audit workflows', () => {
  it('the audit job declares every read it makes (the default token holds none of them)', () => {
    expect(audit.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
      checks: 'read',
      statuses: 'read',
      actions: 'read',
    })
  })

  it('the self-test runs with exactly the audit job\'s permissions', () => {
    expect(selftest.permissions).toEqual(audit.permissions)
  })

  it('the self-test runs the same script with the same gh env and runtime', () => {
    const a = runStep(audit)
    const s = runStep(selftest)
    expect(a).toBeTruthy()
    expect(s).toBeTruthy()
    expect(s.env.GH_TOKEN).toBe(a.env.GH_TOKEN)
    expect(s.env.GH_REPO).toBe(a.env.GH_REPO)
    expect(selftest['runs-on']).toBe(audit['runs-on'])
    const nodeOf = (job: { steps: { uses?: string; with?: { 'node-version'?: string } }[] }) =>
      job.steps.find((x) => String(x.uses ?? '').startsWith('actions/setup-node'))?.with?.['node-version']
    expect(nodeOf(selftest)).toBe(nodeOf(audit))
    expect(s.run).toContain('--require-read')
  })

  it('the self-test triggers on every file that decides whether the audit can read', () => {
    const paths: string[] = wf('merge-audit-selftest.yml').on.pull_request.paths
    for (const p of [
      '.github/workflows/merge-audit.yml',
      '.github/workflows/merge-audit-selftest.yml',
      'scripts/audit-merged-pr.mjs',
      'scripts/lib/merge-audit.mjs',
      'scripts/lib/checks-read.mjs',
    ]) {
      expect(paths).toContain(p)
    }
  })
})
