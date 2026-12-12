import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

// static-guards.yml stopped running on every push to main on 2026-10-09: it is nightly on main now (plus a manual
// dispatch), and still runs on every PR. The tripwire (file the broken-main issue) and its green half (close it) must
// follow: they act for MAIN only, so neither a PR run nor a dispatch on a branch can open or close the issue.
const wf = parseYaml(readFileSync('.github/workflows/static-guards.yml', 'utf8')) as {
  on: Record<string, unknown>
  jobs: Record<string, { if?: string; steps?: { name?: string; if?: string }[] }>
}

describe('static-guards.yml triggers (nightly on main, every PR)', () => {
  it('has no push trigger', () => {
    expect(Object.keys(wf.on)).not.toContain('push')
  })

  it('runs nightly, on dispatch, and on every PR with no path filter', () => {
    // merge_group (2026-11): the required check is asked for again on the merge queue's commit.
    expect(Object.keys(wf.on).sort()).toEqual(['merge_group', 'pull_request', 'schedule', 'workflow_dispatch'])
    expect(wf.on.merge_group).toEqual({ types: ['checks_requested'] })
    const schedule = wf.on.schedule as { cron: string }[]
    expect(schedule).toHaveLength(1)
    expect(schedule[0].cron).toMatch(/^\d+ \d+ \* \* \*$/)
    // pull_request: null/{} — a `paths:` here would make the required check stop reporting on a PR.
    expect(wf.on.pull_request ?? {}).not.toHaveProperty('paths')
  })

  it('the tripwire and the clear step act only for main: not a PR, and ref is main', () => {
    const tripwire = wf.jobs.tripwire.if ?? ''
    const clear = wf.jobs.guards.steps!.find((s) => s.name === 'Clear the broken-main issue')?.if ?? ''
    for (const cond of [tripwire, clear]) {
      expect(cond).toContain("github.event_name != 'pull_request'")
      expect(cond).toContain("github.ref == 'refs/heads/main'")
      expect(cond).not.toContain("'push'")
    }
    expect(tripwire).toContain('failure()')
    expect(clear).toContain('success()')
  })
})
