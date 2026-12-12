// "Embed probe" (.github/workflows/embed-probe.yml) must be OBLIGED on a PR that changes only the source that holds a
// select (app/, lib/), only the baseline file, or only the guard, and must then run its probe STEP: no step-level
// skip can fire for such a PR. The catch this pins (plan 2026-10-29-replay-parity-batch, Codex recheck P2-1):
// isDocsPath() classes docs/**/*.json as documentation, so a docs-only-style skip would swallow a baseline-only PR.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXPECTED_CHECKS, expectedFor, isDocsOnly } from '../lib/expected-checks.mjs'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

const ROOT = process.cwd()
const wf = parseYaml(readFileSync(join(ROOT, '.github', 'workflows', 'embed-probe.yml'), 'utf8')) as any
const names = (files: string[]) => expectedFor(files).map((c: { name: string }) => c.name)

describe('Embed probe is obliged', () => {
  it.each([
    ['source-only change in lib/', ['lib/employees/queries.ts']],
    ['source-only change in app/', ['app/dashboard/admin/master-lists/stores/page.tsx']],
    ['baseline-only change', ['docs/postgrest-embeds-baseline.json']],
    ['guard-only change', ['scripts/check-postgrest-embeds.mjs']],
    ['guard library-only change', ['scripts/lib/postgrest-embeds.mjs']],
    ['migration-only change', ['supabase/migrations/20261029120000_bootstrap_detachment_fks.sql']],
    ['workflow-only change', ['.github/workflows/embed-probe.yml']],
    ['lockfile-only change', ['package-lock.json']],
  ])('%s', (_name, files) => {
    expect(names(files)).toContain('Embed probe')
  })

  it('a renamed-away source file still obliges it (path obligations see the old name too)', () => {
    expect(names([{ filename: 'docs/old.md', previous_filename: 'lib/x/query.ts' } as never])).toContain('Embed probe')
  })

  it('a docs-only PR (markdown outside the guard files) does not', () => {
    expect(names(['docs/notes.md', 'README.md'])).not.toContain('Embed probe')
  })

  it('the registration is by paths, with no docs-only exemption and no always-on', () => {
    const entry = EXPECTED_CHECKS.find((c: { name: string }) => c.name === 'Embed probe') as Record<string, unknown>
    expect(entry.when).toBeUndefined()
    expect(entry.skipsDocsOnly).toBeUndefined()
    expect(entry.reportedBy).toBeUndefined()
  })
})

describe('embed-probe.yml runs the probe step for any PR that reached it', () => {
  it('the baseline file is docs by the shared classifier, which is exactly why the workflow may not use it', () => {
    expect(isDocsOnly(['docs/postgrest-embeds-baseline.json'])).toBe(true)
    const text = readFileSync(join(ROOT, '.github', 'workflows', 'embed-probe.yml'), 'utf8')
    expect(text).not.toContain('ci-docs-only')
    expect(text).not.toContain('isDocsOnly')
  })

  const steps: any[] = wf.jobs.probe.steps
  const probeStep = steps.find((s) => String(s.run ?? '').trim() === 'node scripts/check-postgrest-embeds.mjs')

  it('has a probe step running the guard', () => {
    expect(probeStep).toBeTruthy()
  })

  it('every step after the decide step is gated only on the decide output (nothing keyed on the changed files or a docs flag)', () => {
    const after = steps.slice(steps.findIndex((s) => s.id === 'decide') + 1)
    for (const s of after) {
      const cond = String(s.if ?? '').replace(/\s+/g, ' ').trim()
      if (s.uses === './.github/actions/clear-broken-main') continue // nightly-only green half, tested below
      expect(['', "steps.decide.outputs.run != 'false'"], `step "${s.name ?? s.uses ?? s.run}" has if: ${cond}`).toContain(cond)
    }
    expect(String(probeStep.if).trim()).toBe("steps.decide.outputs.run != 'false'")
  })

  it('the decide step answers run=true for a pull_request, a dispatch and a push without any lookup', () => {
    const decide = steps.find((s) => s.id === 'decide')
    const script = String(decide.run)
    expect(script).toMatch(/if \[ "\$EVENT" != "schedule" \]; then\s+echo "\$EVENT — running"\s+echo 'run=true' >> "\$GITHUB_OUTPUT"\s+exit 0/)
    // the lookups come after that early exit
    expect(script.indexOf('gh api')).toBeGreaterThan(script.indexOf('exit 0'))
  })

  it('only the nightly clears the broken-main issue, and only when it really probed', () => {
    const clear = steps.find((s) => s.uses === './.github/actions/clear-broken-main')
    const cond = String(clear.if).replace(/\s+/g, ' ')
    expect(cond).toBe("success() && github.event_name == 'schedule' && steps.decide.outputs.run != 'false'")
    expect(clear.with.label).toBe('broken-main:embed-probe')
  })

  it('the tripwire files the same label, on the nightly only', () => {
    expect(wf.jobs.tripwire.with.label).toBe('broken-main:embed-probe')
    expect(String(wf.jobs.tripwire.if)).toContain("github.event_name == 'schedule'")
  })

  it('the trigger paths equal the registry paths (lint:checks enforces it; this keeps the failure local)', () => {
    const entry = EXPECTED_CHECKS.find((c: { name: string }) => c.name === 'Embed probe') as { paths: string[] }
    expect([...wf.on.pull_request.paths].sort()).toEqual([...entry.paths].sort())
  })

  it('does not run on push to main (the PR run and the nightly cover it)', () => {
    expect(wf.on.push).toBeUndefined()
  })
})
