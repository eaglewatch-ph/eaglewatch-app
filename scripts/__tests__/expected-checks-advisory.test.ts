import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import {
  verdictFor,
  collapseByName,
  advisoryFailures,
  expectedFor,
  ADVISORY_CHECKS,
  EXPECTED_CHECKS,
} from '../lib/expected-checks.mjs'

// The 2026-08-25 outage, reduced to its shape: an upstream installer flake in
// claude-code-action turned `claude-review` red on every open PR, and because
// verdictFor blocked on ANY red check, `npm run merge` refused every merge —
// with nothing wrong in a single diff. check-expected-checks.mjs had called
// that workflow "advisory commentary by nature; a merge must never depend on
// it" the whole time; registration and blocking were simply separate axes.
//
// These tests pin BOTH halves. Only asserting "the bot no longer blocks" would
// pass just as happily if someone made everything non-blocking, which is the
// far worse failure — so the real gates are asserted alongside it every time.

type Check = { name: string; bucket: string; state?: string; link?: string }

const pass = (name: string): Check => ({ name, bucket: 'pass' })
const failed = (name: string): Check => ({ name, bucket: 'fail', link: `https://ci/${name}` })

// A scripts/ change obliges Static guards + the merged Typecheck + Vitest job —
// and the pipeline-guards commit STATUSES, which every PR owes (when: 'always' since
// 2026-10-06; Cross-model review joins them while ci.review_check is on). They are part of "the real gates" for these tests: a
// verdict that ignored them would pass just as happily on a PR the pipeline never
// judged.
const obliged = expectedFor(['scripts/merge-pr.mjs'])
const PIPELINE = obliged.filter((c: { reportedBy?: string }) => c.reportedBy === 'status').map((c: { name: string }) => pass(c.name))
const GREEN_GATES = [pass('Static guards'), pass('Typecheck + Vitest'), ...PIPELINE]

describe('ADVISORY_CHECKS registry', () => {
  it('names the AI review bot', () => {
    expect(ADVISORY_CHECKS.has('claude-review')).toBe(true)
  })

  it('gives every entry a reason — silence must be justified in writing', () => {
    for (const [name, reason] of ADVISORY_CHECKS) {
      expect(reason?.trim(), `${name} has no reason`).toBeTruthy()
    }
  })

  it('never marks a registered gate advisory', () => {
    const gates = new Set(EXPECTED_CHECKS.map((c: { name: string }) => c.name))
    for (const name of ADVISORY_CHECKS.keys()) expect(gates.has(name)).toBe(false)
  })

  it('stays narrow — E2E in particular must keep blocking when a PR opts in', () => {
    // e2e.yml is a KNOWN_NON_GATE (opt-in via the `run-e2e` label), but a red
    // E2E run is a real test failure. Non-gate must not drift into advisory.
    expect(ADVISORY_CHECKS.has('E2E')).toBe(false)
    expect(ADVISORY_CHECKS.has('e2e')).toBe(false)
  })

  it('mirrors .claude/pipeline.yml ci.advisory_checks — `pipeline ci-wait` and `npm run merge` must agree on what blocks', () => {
    const cfg = parseYaml(readFileSync('.claude/pipeline.yml', 'utf8')) as { ci?: { advisory_checks?: unknown } }
    const listed = cfg.ci?.advisory_checks
    expect(Array.isArray(listed), 'no readable ci.advisory_checks list in .claude/pipeline.yml').toBe(true)
    expect([...(listed as string[])].sort()).toEqual([...ADVISORY_CHECKS.keys()].sort())
  })
})

describe('verdictFor — advisory checks do not block', () => {
  it('does not block on a red claude-review', () => {
    expect(verdictFor(obliged, [...GREEN_GATES, failed('claude-review')])).toEqual([])
  })

  it('does not block on a cancelled claude-review either', () => {
    const checks = [...GREEN_GATES, { name: 'claude-review', bucket: 'cancel' }]
    expect(verdictFor(obliged, checks)).toEqual([])
  })

  it('still blocks when a real gate is red', () => {
    const reasons = verdictFor(obliged, [failed('Static guards'), pass('Typecheck + Vitest'), ...PIPELINE])
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toMatch(/"Static guards" failed/)
  })

  it('blocks on the real gate only, ignoring the bot beside it', () => {
    const reasons = verdictFor(obliged, [
      failed('Static guards'),
      pass('Typecheck + Vitest'),
      ...PIPELINE,
      failed('claude-review'),
    ])
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toMatch(/Static guards/)
    expect(reasons.join()).not.toMatch(/claude-review/)
  })

  it('still blocks when an obliged gate never reported', () => {
    // The gap the whole registry exists for: a guard that did not run is not a
    // guard that passed. A red advisory check must not mask it.
    const reasons = verdictFor(obliged, [pass('Static guards'), ...PIPELINE, failed('claude-review')])
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toMatch(/"Typecheck \+ Vitest" never reported/)
  })
})

describe('advisoryFailures — not blocking still means reported', () => {
  it('surfaces a red advisory check with its reason and link', () => {
    const found = advisoryFailures([...GREEN_GATES, failed('claude-review')])
    expect(found).toHaveLength(1)
    expect(found[0].name).toBe('claude-review')
    expect(found[0].link).toBe('https://ci/claude-review')
    expect(found[0].why).toBe(ADVISORY_CHECKS.get('claude-review'))
  })

  it('says nothing when the bot is green', () => {
    expect(advisoryFailures([...GREEN_GATES, pass('claude-review')])).toEqual([])
  })

  it('never reports a red real gate as merely advisory', () => {
    expect(advisoryFailures([failed('Static guards'), pass('Typecheck + Vitest'), ...PIPELINE])).toEqual([])
  })
})

// ── 'skipping' no longer satisfies an obligation (2026-09-15) ────────────────
//
// The obliged workflows skip DRAFT PRs, so a 'skipping' entry on an obliged
// name is the run from the draft push — the suite did not run. PR #1109 merged
// on exactly that shape while the real run was still in progress.
describe('verdictFor — a skipped obliged check is not a pass', () => {
  // components/ is covered only by the always-on gates; a lib/ or app/ file would also oblige "Embed probe"
  const obliged = expectedFor(['components/x.tsx'])

  it('blocks when an obliged check reports skipping', () => {
    const reasons = verdictFor(obliged, [pass('Static guards'), ...PIPELINE, { name: 'Typecheck + Vitest', bucket: 'skipping' }])
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toMatch(/"Typecheck \+ Vitest" ended in state 'skipping'/)
  })

  it('still ignores a skipped job that is not an obliged name (the tripwires)', () => {
    const checks = [...obliged.map((e) => pass(e.name)), { name: 'tripwire / Flag on main', bucket: 'skipping' }]
    expect(verdictFor(obliged, checks)).toEqual([])
  })

  it('lets the real run win over a stale draft-era skip of the same name, in either order', () => {
    const skip = { name: 'Typecheck + Vitest', bucket: 'skipping' }
    const real = pass('Typecheck + Vitest')
    expect(verdictFor(obliged, [pass('Static guards'), ...PIPELINE, skip, real])).toEqual([])
    expect(verdictFor(obliged, [pass('Static guards'), ...PIPELINE, real, skip])).toEqual([])
  })
})

describe('collapseByName', () => {
  it('keeps one entry per name, dropping a skipping beside a real entry', () => {
    const out = collapseByName([
      { name: 'A', bucket: 'skipping' },
      { name: 'A', bucket: 'pass' },
      { name: 'B', bucket: 'pass' },
      { name: 'B', bucket: 'skipping' },
    ])
    expect(out).toEqual([
      { name: 'A', bucket: 'pass' },
      { name: 'B', bucket: 'pass' },
    ])
  })

  it('between two real entries the later one wins', () => {
    const out = collapseByName([
      { name: 'A', bucket: 'fail' },
      { name: 'A', bucket: 'pass' },
    ])
    expect(out).toEqual([{ name: 'A', bucket: 'pass' }])
  })
})

// ── The react-hooks lint's own config obliges its job (clock follow-ups PR 6) ─
//
// `npm run lint:hooks` is a step in checks.yml's Typecheck + Vitest job. A PR
// touching ONLY eslint.config.mjs or eslint-suppressions.json must still run
// it — otherwise a loosened config or a hand-grown suppressions file merges
// unlinted. checks.yml's `paths:` list mirrors this one by hand.
describe('expectedFor — the hooks-lint config files oblige Typecheck + Vitest', () => {
  it.each(['eslint.config.mjs', 'eslint-suppressions.json'])('%s alone obliges it', (file) => {
    expect(expectedFor([file]).map((c) => c.name)).toContain('Typecheck + Vitest')
  })
})
