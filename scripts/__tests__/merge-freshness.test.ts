// #1228 and #1222 each passed CI alone and broke main together on 2026-09-30
// (fixed by #1234). #1228's green "Typecheck + Vitest" run had tested
//   Merge aea2d60a… into 45ae7847…
// — a main from before #1222 and #1232 landed — and `npm run merge` merged it
// on those checks at 02:52:44Z, when main was already 4c0afb36.
//
// These tests pin the rule that closes that gap: green is only green against
// main's CURRENT tip, and a base we cannot read is never assumed current.
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import {
  parseTestedMerge,
  jobIdFromLink,
  freshnessVerdict,
  nextFreshnessStep,
  assessStaleChecks,
  assessDisjointBehind,
  parseBehindPolicy,
  PR_FILES_CAP,
  DIR_LOOKUP_CAP,
  parsePrFilesOutput,
  parsePrFilesDetail,
  prFilesApiArgs,
} from '../lib/merge-freshness.mjs'
import { EXPECTED_CHECKS } from '../lib/expected-checks.mjs'

// The real #1228 values, from the job log of run 36661001871.
const HEAD_1228 = 'aea2d60a1c1dda63076638baa56f4b967f691104'
const BASE_TESTED_1228 = '45ae7847911c495f35aaa6a2dea3785a058bceba' // before #1222
const MAIN_AT_MERGE_1228 = '4c0afb366f6298d6803e4ad27a230b8b6b350060' // after #1222 + #1232
const CHECKOUT_LINE_1228 =
  '2026-09-30T02:41:46.3590838Z HEAD is now at f9640c9 Merge ' +
  `${HEAD_1228} into ${BASE_TESTED_1228}`

// runHead is the job's own head_sha; by default the run belongs to the head it merged.
const tested = (name: string, head: string, base: string, runHead: string | null = head) => ({
  name,
  runHead,
  tested: { head, base },
})
const unreadableLog = (name: string) => ({ name, runHead: HEAD_1228, tested: null })
const OLD_HEAD = '1d8e889439e94111386cb6f67b9ff5f0a68a53d9'

describe('parseTestedMerge', () => {
  it('reads the head and base out of the real #1228 checkout line', () => {
    const log = ['Syncing repository: ianjamila/eaglewatch', CHECKOUT_LINE_1228, 'Run npm ci'].join('\n')
    expect(parseTestedMerge(log)).toEqual({ head: HEAD_1228, base: BASE_TESTED_1228 })
  })

  // A checkout of the head itself (ref: head.sha) never tested a merge at all.
  it('returns null for a checkout that was not a test merge', () => {
    expect(parseTestedMerge('HEAD is now at 1d8e889 Sound-off auto-suggest: use the open Start')).toBeNull()
  })

  it('returns null for an empty or missing log', () => {
    expect(parseTestedMerge('')).toBeNull()
    expect(parseTestedMerge(undefined as unknown as string)).toBeNull()
  })

  it('ignores a "Merge … into …" that is not on the checkout line', () => {
    expect(parseTestedMerge(`echo "Merge ${HEAD_1228} into ${BASE_TESTED_1228}"`)).toBeNull()
  })
})

describe('jobIdFromLink', () => {
  it('extracts the job id from an Actions details link', () => {
    expect(
      jobIdFromLink('https://github.com/ianjamila/eaglewatch/actions/runs/36661001871/job/109715528754'),
    ).toBe('109715528754')
  })

  it('returns null for a check that is not an Actions job', () => {
    expect(jobIdFromLink('https://vercel.com/example-team-projects/eaglewatch/HPuFFNFc8hg3')).toBeNull()
    expect(jobIdFromLink(undefined as unknown as string)).toBeNull()
  })
})

describe('freshnessVerdict', () => {
  // The bug, in one test.
  it('calls #1228 stale: its green run tested a main two merges old', () => {
    const v = freshnessVerdict({
      baseTip: MAIN_AT_MERGE_1228,
      headSha: HEAD_1228,
      headContainsBase: false,
      tested: [tested('Typecheck + Vitest', HEAD_1228, BASE_TESTED_1228)],
    })
    expect(v.verdict).toBe('stale')
    expect(v.why).toContain('Typecheck + Vitest')
    expect(v.why).toContain('45ae7847')
    expect(v.why).toContain('4c0afb36')
  })

  it('is fresh when every required check tested against the current tip', () => {
    expect(
      freshnessVerdict({
        baseTip: MAIN_AT_MERGE_1228,
        headSha: HEAD_1228,
        headContainsBase: false,
        tested: [
          tested('Static guards', HEAD_1228, MAIN_AT_MERGE_1228),
          tested('Typecheck + Vitest', HEAD_1228, MAIN_AT_MERGE_1228),
        ],
      }).verdict,
    ).toBe('fresh')
  })

  it('is stale when even one of several required checks tested an older main', () => {
    expect(
      freshnessVerdict({
        baseTip: MAIN_AT_MERGE_1228,
        headSha: HEAD_1228,
        headContainsBase: false,
        tested: [
          tested('Static guards', HEAD_1228, MAIN_AT_MERGE_1228),
          tested('Typecheck + Vitest', HEAD_1228, BASE_TESTED_1228),
        ],
      }).verdict,
    ).toBe('stale')
  })

  // A branch that already contains main's tip: every merge of it with any main
  // up to that tip IS the branch, so the base the checks saw cannot matter.
  it('is fresh without reading any log when the head already contains the tip', () => {
    expect(
      freshnessVerdict({
        baseTip: MAIN_AT_MERGE_1228,
        headSha: HEAD_1228,
        headContainsBase: true,
        tested: [unreadableLog('Typecheck + Vitest')],
      }).verdict,
    ).toBe('fresh')
  })

  // A re-run keeps its original merge commit: green, but for a head the PR no
  // longer has.
  it('is stale when a check tested a different head than the PR has now', () => {
    const v = freshnessVerdict({
      baseTip: MAIN_AT_MERGE_1228,
      headSha: HEAD_1228,
      headContainsBase: false,
      tested: [tested('Typecheck + Vitest', OLD_HEAD, MAIN_AT_MERGE_1228, HEAD_1228)],
    })
    expect(v.verdict).toBe('stale')
    expect(v.why).toContain('tested head 1d8e8894')
  })

  // The safe direction: an unreadable base is never assumed to be the tip.
  it('is unknown — not fresh — when a required check log cannot be read', () => {
    const v = freshnessVerdict({
      baseTip: MAIN_AT_MERGE_1228,
      headSha: HEAD_1228,
      headContainsBase: false,
      tested: [
        tested('Static guards', HEAD_1228, MAIN_AT_MERGE_1228),
        unreadableLog('Typecheck + Vitest'),
      ],
    })
    expect(v.verdict).toBe('unknown')
    expect(v.why).toContain('Typecheck + Vitest')
  })

  it('is unknown when the compare read failed and a log is unreadable too', () => {
    expect(
      freshnessVerdict({
        baseTip: MAIN_AT_MERGE_1228,
        headSha: HEAD_1228,
        headContainsBase: null,
        tested: [unreadableLog('Typecheck + Vitest')],
      }).verdict,
    ).toBe('unknown')
  })

  it('reports stale over unknown when both apply — the stale check is the actionable one', () => {
    expect(
      freshnessVerdict({
        baseTip: MAIN_AT_MERGE_1228,
        headSha: HEAD_1228,
        headContainsBase: false,
        tested: [
          unreadableLog('Static guards'),
          tested('Typecheck + Vitest', HEAD_1228, BASE_TESTED_1228),
        ],
      }).verdict,
    ).toBe('stale')
  })

  it.each([null, '', 'main', '4c0afb36'])(
    'is unknown when the base tip is unreadable (%s), even if the head claims to contain it',
    (baseTip) => {
      expect(
        freshnessVerdict({
          baseTip,
          headSha: HEAD_1228,
          headContainsBase: true,
          tested: [],
        }).verdict,
      ).toBe('unknown')
    },
  )

  // Review of #1241: `gh pr checks` reads the last-commit rollup, not the head
  // ref. Right after `gh pr update-branch` it can still list the OLD head's
  // all-green checks while the new head already contains main — the shortcut
  // alone would then merge the new head on the old head's checks.
  it('is unbound — not fresh — when green checks belong to an older head, even if the head contains the tip', () => {
    const v = freshnessVerdict({
      baseTip: MAIN_AT_MERGE_1228,
      headSha: HEAD_1228,
      headContainsBase: true,
      tested: [{ name: 'Typecheck + Vitest', runHead: OLD_HEAD }],
    })
    expect(v.verdict).toBe('unbound')
    expect(v.why).toContain('green for head 1d8e8894')
  })

  it('is unbound when the job record cannot say which head it ran on', () => {
    expect(
      freshnessVerdict({
        baseTip: MAIN_AT_MERGE_1228,
        headSha: HEAD_1228,
        headContainsBase: true,
        tested: [{ name: 'Typecheck + Vitest', runHead: null }],
      }).verdict,
    ).toBe('unbound')
  })

  it('is fresh via the shortcut once every check is bound to the head', () => {
    expect(
      freshnessVerdict({
        baseTip: MAIN_AT_MERGE_1228,
        headSha: HEAD_1228,
        headContainsBase: true,
        tested: [{ name: 'Typecheck + Vitest', runHead: HEAD_1228 }],
      }).verdict,
    ).toBe('fresh')
  })

  it('is fresh when no required check ran — nothing guarded to have gone stale', () => {
    expect(
      freshnessVerdict({
        baseTip: MAIN_AT_MERGE_1228,
        headSha: HEAD_1228,
        headContainsBase: false,
        tested: [],
      }).verdict,
    ).toBe('fresh')
  })
})

describe('nextFreshnessStep', () => {
  const base = { updatesDone: 0, maxUpdates: 2, mayUpdate: true }

  it('merges when fresh — whatever the budget or flags say', () => {
    expect(nextFreshnessStep({ ...base, verdict: 'fresh' })).toBe('merge')
    expect(nextFreshnessStep({ ...base, verdict: 'fresh', mayUpdate: false })).toBe('merge')
    expect(nextFreshnessStep({ ...base, verdict: 'fresh', updatesDone: 2 })).toBe('merge')
  })

  it.each(['stale', 'unknown'] as const)('updates the branch when %s and allowed', (verdict) => {
    expect(nextFreshnessStep({ ...base, verdict })).toBe('update')
  })

  it.each(['stale', 'unknown', 'unbound'] as const)('never merges when %s', (verdict) => {
    for (const mayUpdate of [true, false]) {
      for (const updatesDone of [0, 1, 2, 5]) {
        expect(nextFreshnessStep({ ...base, verdict, mayUpdate, updatesDone })).not.toBe('merge')
      }
    }
  })

  it('waits — never updates or merges — when the checks are not the head\'s, until the wait budget is spent', () => {
    const unbound = { ...base, verdict: 'unbound' as const, maxWaits: 3 }
    expect(nextFreshnessStep({ ...unbound, waitsDone: 0 })).toBe('wait')
    expect(nextFreshnessStep({ ...unbound, waitsDone: 2 })).toBe('wait')
    expect(nextFreshnessStep({ ...unbound, waitsDone: 3 })).toBe('block')
    // Waiting is read-only, so --dry-run / --no-update may still do it.
    expect(nextFreshnessStep({ ...unbound, mayUpdate: false })).toBe('wait')
  })

  it('refuses instead of updating under --no-update / --dry-run', () => {
    expect(nextFreshnessStep({ ...base, verdict: 'stale', mayUpdate: false })).toBe('block')
  })

  it('refuses once main has moved past every allowed update', () => {
    expect(nextFreshnessStep({ ...base, verdict: 'stale', updatesDone: 1 })).toBe('update')
    expect(nextFreshnessStep({ ...base, verdict: 'stale', updatesDone: 2 })).toBe('block')
  })
})

describe('freshnessVerdict — what a stale verdict hands to assessStaleChecks', () => {
  it('names each check that tested an older main, with the base it tested', () => {
    const v = freshnessVerdict({
      baseTip: MAIN_AT_MERGE_1228,
      headSha: HEAD_1228,
      headContainsBase: false,
      tested: [
        tested('Static guards', HEAD_1228, MAIN_AT_MERGE_1228),
        tested('Typecheck + Vitest', HEAD_1228, BASE_TESTED_1228),
      ],
    })
    expect(v.staleChecks).toEqual([{ name: 'Typecheck + Vitest', base: BASE_TESTED_1228 }])
    expect(v.onlyOlderMain).toBe(true)
  })

  it('is not only-older-main when a check also tested a different head', () => {
    const v = freshnessVerdict({
      baseTip: MAIN_AT_MERGE_1228,
      headSha: HEAD_1228,
      headContainsBase: false,
      tested: [
        tested('Static guards', OLD_HEAD, MAIN_AT_MERGE_1228, HEAD_1228),
        tested('Typecheck + Vitest', HEAD_1228, BASE_TESTED_1228),
      ],
    })
    expect(v.verdict).toBe('stale')
    expect(v.onlyOlderMain).toBe(false)
  })

  it("is not only-older-main when another check's log could not be read", () => {
    const v = freshnessVerdict({
      baseTip: MAIN_AT_MERGE_1228,
      headSha: HEAD_1228,
      headContainsBase: false,
      tested: [unreadableLog('Static guards'), tested('Typecheck + Vitest', HEAD_1228, BASE_TESTED_1228)],
    })
    expect(v.verdict).toBe('stale')
    expect(v.onlyOlderMain).toBe(false)
  })
})

// assessStaleChecks — may a check that ran against an older main still stand?
// See the "GREEN AGAINST WHICH MAIN?" paragraph in scripts/merge-pr.mjs.
describe('assessStaleChecks', () => {
  const B = BASE_TESTED_1228
  const B2 = 'e'.repeat(40)
  const MIGRATION = 'supabase/migrations/20261008120000_add_thing.sql'
  const SQL_ARM = 'scripts/sql-arms/thing.sql'
  const SQL_TEST = 'supabase/tests/thing.test.sql'
  const ok = (...files: string[]) => ({ status: 'ahead', files })
  type Compare = { status: string; files: string[] | null } | null

  const assess = (names: string[], prFiles: string[], mainChanged: Record<string, Compare>) =>
    assessStaleChecks({
      staleChecks: names.map((name) => ({ name, base: B })),
      prFiles,
      mainChangedFilesByBase: mainChanged,
      expectedChecks: EXPECTED_CHECKS,
    })

  describe('narrow rule — main changed nothing the check watches', () => {
    it('docs-only main commits leave a Vitest result valid', () => {
      const [v] = assess(['Typecheck + Vitest'], ['app/page.tsx'], {
        [B]: ok('docs/notes.md', '.claude/skills/x/SKILL.md'),
      })
      expect(v).toMatchObject({ name: 'Typecheck + Vitest', valid: true, rule: 'narrow' })
      expect(v.why).toContain("main's 2 new file(s) since 45ae7847 touch nothing it watches")
    })

    it('a main change under a watched path invalidates it', () => {
      const [v] = assess(['Typecheck + Vitest'], ['app/page.tsx'], { [B]: ok('docs/notes.md', 'lib/util.ts') })
      expect(v.valid).toBe(false)
      expect(v.rule).toBeNull()
      expect(v.why).toContain('lib/util.ts')
    })

    it('judges each check by its OWN path filter', () => {
      // docs/audits/notes.md is watched by Replay from zero (docs/audits/**), not by Typecheck + Vitest (docs).
      const verdicts = assess(['Typecheck + Vitest', 'Replay from zero'], ['app/page.tsx'], {
        [B]: ok('docs/audits/notes.md'),
      })
      expect(verdicts.map((v) => [v.name, v.valid])).toEqual([
        ['Typecheck + Vitest', true],
        ['Replay from zero', false],
      ])
    })

    it('an identical compare (no new files) leaves it valid', () => {
      const [v] = assess(['Typecheck + Vitest'], ['app/page.tsx'], { [B]: { status: 'identical', files: [] } })
      expect(v.valid).toBe(true)
    })

    it('a renamed-away file counts (the caller lists previous names too)', () => {
      const [v] = assess(['Typecheck + Vitest'], ['app/page.tsx'], { [B]: ok('docs/new-name.md', 'lib/old-name.ts') })
      expect(v.valid).toBe(false)
    })

    // `when: 'always'` registrations carry no `paths` (the pipeline onboarding made
    // the four required checks report on every PR). Reading `check.paths` on them
    // threw — the gate crashed on the first stale always-on check.
    it('an always-on check ignores docs (isDocsPath) and watches everything else', () => {
      for (const name of ['Typecheck + Vitest', 'Static guards']) {
        const reg = EXPECTED_CHECKS.find((c) => c.name === name)
        expect(reg).toMatchObject({ when: 'always' })
        expect(reg).not.toHaveProperty('paths')
        const [docs] = assess([name], ['app/page.tsx'], { [B]: ok('docs/notes.md', 'README.md', '.claude/skills/x/SKILL.md') })
        expect(docs).toMatchObject({ valid: true, rule: 'narrow' })
        // docs/audits non-markdown is test input (two SQL arms read it): watched
        const [audit] = assess([name], ['app/page.tsx'], { [B]: ok('docs/audits/2026-09-16-grant-drift/ci-catalog.json') })
        expect(audit.valid).toBe(false)
        const [claudeMd] = assess([name], ['app/page.tsx'], { [B]: ok('CLAUDE.md') })
        expect(claudeMd.valid).toBe(false)
        // outside every old path filter, but not docs: watched
        const [config] = assess([name], ['app/page.tsx'], { [B]: ok('supabase/config.toml') })
        expect(config.valid).toBe(false)
      }
    })

    it('a status-reported always-on guard watches every file, docs included', () => {
      const statuses = EXPECTED_CHECKS.filter((c) => c.reportedBy === 'status').map((c) => c.name)
      // (2026-10-29: Cross-model review, `when: 'review-check'`, watches every file too — a review covers the whole content)
      expect(statuses).toEqual(['Test integrity', 'Hard-stop scan', 'Cross-model review'])
      const verdicts = assess(statuses, ['app/page.tsx'], { [B]: ok('docs/notes.md') })
      expect(verdicts.map((v) => v.valid)).toEqual([false, false, false])
      expect(verdicts[0].why).toContain('docs/notes.md')
    })

    it('an always-on check still clears on an identical compare', () => {
      const [v] = assess(['Static guards'], ['app/page.tsx'], { [B]: { status: 'identical', files: [] } })
      expect(v).toMatchObject({ valid: true, rule: 'narrow' })
    })
  })

  describe('database-PR carve-out', () => {
    const appCode = ['app/dashboard/page.tsx', 'lib/dtr-actions.ts', 'components/Foo.tsx']

    it.each([
      ['a migration', [MIGRATION]],
      ['a SQL arm', [SQL_ARM]],
      ['a SQL test', [SQL_TEST]],
      ['all three kinds', [MIGRATION, SQL_ARM, SQL_TEST]],
    ])('%s only PR: app-code-only main keeps every stale check valid', (_label, prFiles) => {
      const verdicts = assess(['Static guards', 'Typecheck + Vitest', 'Replay from zero', 'SQL arms'], prFiles, {
        [B]: ok(...appCode),
      })
      expect(verdicts.every((v) => v.valid)).toBe(true)
      // Replay from zero / SQL arms do not watch app code, so they pass on the narrow rule.
      expect(verdicts.find((v) => v.name === 'SQL arms')!.rule).toBe('narrow')
      const vitest = verdicts.find((v) => v.name === 'Typecheck + Vitest')!
      expect(vitest.rule).toBe('db-carve-out')
      expect(vitest.why).toContain('database-only PR')
    })

    it.each([
      ['supabase/** (a function)', 'supabase/functions/x/index.ts'],
      ['supabase/** (config)', 'supabase/config.toml'],
      ['scripts/**', 'scripts/check-something.mjs'],
      ['.github/** (a workflow)', '.github/workflows/migration-replay.yml'],
      ['a *.test.ts file', 'lib/dar/coverage.test.ts'],
      ['a *.spec.tsx file', 'components/Foo.spec.tsx'],
      ['an __tests__/ file', 'lib/dar/__tests__/helpers.ts'],
      ['an e2e/ file', 'e2e/fixtures/seed.ts'],
      ['package.json', 'package.json'],
      ['package-lock.json', 'package-lock.json'],
      ['tsconfig.json', 'tsconfig.json'],
      ['a vitest config', 'vitest.config.ts'],
      ['a data file the replay validator reads (.json under lib/)', 'lib/dmc/placeholder-history-inventory.json'],
      ['a root config file', 'next.config.ts'],
      ['a .sql file outside supabase/', 'lib/dmc/seed.sql'],
      ['a .yml file under docs/', 'docs/ci/pipeline.yml'],
      ['an unlisted top-level directory', 'middleware/auth.ts'],
      ['an extensionless file', 'lib/Makefile'],
    ])('is blocked by %s on main', (_label, blocker) => {
      const [v] = assess(['Typecheck + Vitest'], [MIGRATION], { [B]: ok(...appCode, blocker) })
      expect(v.valid).toBe(false)
      expect(v.rule).toBeNull()
    })

    it.each([
      'app/globals.css',
      'hooks/useThing.ts',
      'lib/util.mjs',
      'components/Icon.jsx',
      'public/logo.svg',
      'public/hero.webp',
      'public/favicon.ico',
      'docs/notes.md',
    ])('app code on the allowlist (%s) does not block it', (file) => {
      const [v] = assess(['Typecheck + Vitest'], [MIGRATION], { [B]: ok(file, 'lib/dtr-actions.ts') })
      expect(v).toMatchObject({ valid: true, rule: 'db-carve-out' })
    })

    // scripts/sql-arms/20261012100000-gm-commit-transition.mjs reads lib/movements/status-transitions.ts
    // (GM_UPDATABLE_COLUMNS parity), so expected-checks.mjs registers it as a SQL arms / Replay path. It is
    // app code, so the carve-out's allowlist alone would wave it through.
    describe('a file the check names in its paths is input to it, not "app code only"', () => {
      const TRANSITIONS = 'lib/movements/status-transitions.ts'

      it.each(['SQL arms', 'Replay from zero'])('%s stays stale when main touches lib/movements/status-transitions.ts', (name) => {
        const [v] = assess([name], [MIGRATION, SQL_ARM], { [B]: ok('lib/dtr-actions.ts', TRANSITIONS) })
        expect(v.valid).toBe(false)
        expect(v.rule).toBeNull()
        expect(v.why).toContain(TRANSITIONS)
      })

      it('the same PR keeps SQL arms valid when main touches only unrelated app code', () => {
        const [v] = assess(['SQL arms'], [MIGRATION, SQL_ARM], { [B]: ok('lib/dtr-actions.ts') })
        expect(v).toMatchObject({ valid: true, rule: 'narrow' })
      })

      it('Typecheck + Vitest (watches it only through when: always) keeps the carve-out', () => {
        const [v] = assess(['Typecheck + Vitest'], [MIGRATION, SQL_ARM], { [B]: ok('lib/dtr-actions.ts', TRANSITIONS) })
        expect(v).toMatchObject({ valid: true, rule: 'db-carve-out' })
      })
    })

    it('one non-SQL file in the PR switches the carve-out off', () => {
      const [v] = assess(['Typecheck + Vitest'], [MIGRATION, 'lib/helper.ts'], { [B]: ok(...appCode) })
      expect(v.valid).toBe(false)
    })

    it('an empty PR file list never qualifies', () => {
      const [v] = assess(['Typecheck + Vitest'], [], { [B]: ok(...appCode) })
      expect(v.valid).toBe(false)
    })

    const migrations = (n: number) =>
      Array.from({ length: n }, (_, i) => `supabase/migrations/2026100800${String(i).padStart(4, '0')}_x.sql`)

    it("a PR file list as long as GitHub's files endpoint cap might be cut off — no carve-out", () => {
      const [v] = assess(['Typecheck + Vitest'], migrations(PR_FILES_CAP), { [B]: ok(...appCode) })
      expect(v.valid).toBe(false)
    })

    it('a complete list longer than one page (100) still qualifies', () => {
      const [v] = assess(['Typecheck + Vitest'], migrations(PR_FILES_CAP - 1), { [B]: ok(...appCode) })
      expect(v).toMatchObject({ valid: true, rule: 'db-carve-out' })
    })
  })

  describe('fail safe — never skip on uncertainty', () => {
    const prFiles = [MIGRATION]
    const docsOnly = ['docs/a.md']

    it('no compare result for the base (call failed) → stale', () => {
      expect(assess(['Typecheck + Vitest'], prFiles, { [B]: null })[0].valid).toBe(false)
      expect(assess(['Typecheck + Vitest'], prFiles, {})[0].valid).toBe(false)
    })

    it.each(['diverged', 'behind', '', undefined])('compare status %s → stale', (status) => {
      const [v] = assess(['Typecheck + Vitest'], prFiles, { [B]: { status: status as string, files: docsOnly } })
      expect(v.valid).toBe(false)
    })

    it('a missing files array → stale (treated as truncated)', () => {
      const [v] = assess(['Typecheck + Vitest'], prFiles, { [B]: { status: 'ahead', files: null } })
      expect(v.valid).toBe(false)
      expect(v.why).toMatch(/truncated/)
    })

    it('300 files (the compare cap) → stale, even when none of them matters', () => {
      const files = Array.from({ length: 300 }, (_, i) => `docs/note-${i}.md`)
      expect(assess(['Typecheck + Vitest'], prFiles, { [B]: ok(...files) })[0].valid).toBe(false)
      expect(assess(['Typecheck + Vitest'], prFiles, { [B]: ok(...files.slice(1)) })[0].valid).toBe(true)
    })

    it('a check that is not in the registry cannot be judged → stale', () => {
      const [v] = assess(['Some new guard'], prFiles, { [B]: ok(...docsOnly) })
      expect(v.valid).toBe(false)
    })
  })

  describe('several checks and several bases', () => {
    it('mixed: one check still valid, one not → the caller sees a non-valid verdict', () => {
      const verdicts = assess(['Typecheck + Vitest', 'Replay from zero'], ['app/page.tsx'], {
        [B]: ok('docs/audits/notes.md'),
      })
      expect(verdicts.map((v) => v.valid)).toEqual([true, false])
    })

    it('each check is looked up under the base IT tested', () => {
      const verdicts = assessStaleChecks({
        staleChecks: [
          { name: 'Typecheck + Vitest', base: B },
          { name: 'Static guards', base: B2 },
        ],
        prFiles: ['app/page.tsx'],
        mainChangedFilesByBase: { [B]: ok('docs/a.md'), [B2]: ok('lib/x.ts') },
        expectedChecks: EXPECTED_CHECKS,
      })
      expect(verdicts.map((v) => [v.name, v.valid])).toEqual([
        ['Typecheck + Vitest', true],
        ['Static guards', false],
      ])
    })
  })
})

describe('the PR file-list read shared by the merge gate and the post-merge audit', () => {
  it('pages through pulls/<n>/files, never the 100-file pr view', () => {
    const args = prFilesApiArgs(1340)
    expect(args).toContain('--paginate')
    expect(args.join(' ')).toContain('repos/{owner}/{repo}/pulls/1340/files?per_page=100')
  })

  it('lists a rename under BOTH names (the old path is changed by the PR too)', () => {
    expect(prFilesApiArgs(1340).join(' ')).toContain('previous_filename')
  })

  it('reads one JSON string per line, skipping blank lines', () => {
    expect(parsePrFilesOutput('"a.ts"\n\n"dir/with \\"quote\\".md"\n')).toEqual(['a.ts', 'dir/with "quote".md'])
    expect(parsePrFilesOutput('')).toEqual([])
  })

  const rec = (f: string, s: string, p: string | null = null) => JSON.stringify({ f, p, s })

  it('reads file records: a rename lists both names; added = status added, or the NEW name of a rename / copy', () => {
    const out = [rec('a.ts', 'modified'), rec('b.ts', 'added'), rec('new/c.ts', 'renamed', 'old/c.ts'), rec('d.ts', 'copied'), rec('e.ts', 'removed')].join('\n')
    expect(parsePrFilesDetail(out)).toEqual({ files: ['a.ts', 'b.ts', 'new/c.ts', 'old/c.ts', 'd.ts', 'e.ts'], added: ['b.ts', 'new/c.ts', 'd.ts'] })
    expect(parsePrFilesOutput(out)).toEqual(['a.ts', 'b.ts', 'new/c.ts', 'old/c.ts', 'd.ts', 'e.ts'])
  })

  it('has no added list when a line carries no status (plain strings, or a record without one)', () => {
    expect(parsePrFilesDetail('"a.ts"\n')).toEqual({ files: ['a.ts'], added: null })
    expect(parsePrFilesDetail('{"f":"a.ts","p":null}')).toEqual({ files: ['a.ts'], added: null })
  })

  it('an empty read is an empty list with nothing added', () => {
    expect(parsePrFilesDetail('')).toEqual({ files: [], added: [] })
  })

  it('asks jq for the status as well as both names', () => {
    expect(prFilesApiArgs(1340).join(' ')).toContain('s: .status')
  })

  it.each([
    ['an unparseable line', '"a.ts"\n{"truncated":'],
    ['a JSON value that is not a string', '"a.ts"\n{"filename":"b.ts"}'],
    ['a record whose previous name is not a string', '{"f":"a.ts","p":3,"s":"added"}'],
    ['a bare, unquoted path', 'a.ts'],
  ])('is not a file list when it holds %s', (_, out) => {
    expect(parsePrFilesOutput(out)).toBeNull()
  })
})

// ── The disjoint-behind rule: the gate's half of the pipeline's merge.behind_base: disjoint ──────────────────────
describe('parseBehindPolicy — main\'s pipeline config, parsed as the pipeline parses it', () => {
  const yml = (merge: string) => `version: 1\nproject: test\nverify:\n  full: x\n  quick: y\n${merge}`

  it('reads behind_base: disjoint with its stale paths and the verify.ci_proof_inputs', () => {
    const p = parseBehindPolicy(
      yml('  deferrable_steps: [sql-arms]\n  ci_proof:\n    sql-arms: { workflow: .github/workflows/w.yml, job: j, event: pull_request }\n  ci_proof_inputs: ["e2e/proof/**"]\nmerge:\n  behind_base: disjoint\n  behind_base_stale_paths: ["package.json", "supabase/**"]\n'),
    )
    expect(p).toEqual({ ok: true, stale: ['package.json', 'supabase/**'], inputs: ['e2e/proof/**'] })
  })

  it.each([
    ['absent (a file that could not be read)', null],
    ['not disjoint (the default is update)', yml('')],
    ['update, written out', yml('merge:\n  behind_base: update\n')],
    ['an invalid mode', yml('merge:\n  behind_base: sometimes\n')],
    ['an invalid config (a stale path that is not a list)', yml('merge:\n  behind_base: disjoint\n  behind_base_stale_paths: nope\n')],
    ['unparseable text', 'version: [1\n  : :'],
  ])('refuses when the policy is %s', (_label, text) => {
    expect(parseBehindPolicy(text).ok).toBe(false)
  })

  // The vendored validateConfig rejects unknown keys (fail closed): a repo config the gate cannot parse would silently turn the
  // owner's disjoint ruling off. Pin the REAL file.
  describe("this repo's own .claude/pipeline.yml", () => {
    const text = fs.readFileSync(path.resolve(__dirname, '..', '..', '.claude', 'pipeline.yml'), 'utf8')

    it('parses, opts in to disjoint, and carries the stale paths and the CI-proof inputs the rule needs', () => {
      const p = parseBehindPolicy(text)
      expect(p.ok).toBe(true)
      if (!p.ok) return
      expect(p.stale).toEqual(expect.arrayContaining(['scripts/**', 'e2e/**', 'package.json']))
      const verify = (parseYaml(text) as { verify: { ci_proof_inputs?: string[] } }).verify
      expect(verify.ci_proof_inputs?.length).toBeGreaterThan(0)
      expect(p.inputs).toEqual(verify.ci_proof_inputs)
    })

    it('stops parsing when a key is unknown or the mode is flipped (so the test above bites)', () => {
      expect(parseBehindPolicy(text + '\n  behind_base_typo: x\n').ok).toBe(false)
      expect(parseBehindPolicy(text.replace('behind_base: disjoint', 'behind_base: update')).ok).toBe(false)
    })
  })
})

describe('assessDisjointBehind — behind main, but main\'s new files are disjoint from the PR', () => {
  const B = 'a'.repeat(40)
  const B2 = 'c'.repeat(40)
  const policy = { ok: true as const, stale: ['package.json', 'supabase/**', 'scripts/**', 'e2e/**'], inputs: ['e2e/proof/**'] }
  const cmp = (files: string[], extra: Record<string, unknown> = {}) => ({ status: 'ahead', files, removed: [] as string[], ...extra })
  const base = {
    policy: policy as Parameters<typeof assessDisjointBehind>[0]['policy'],
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    prFiles: ['components/bar.tsx'],
    prAdded: [] as string[] | null, // components/bar.tsx is modified, not added
    bases: [B],
    mainChangedFilesByBase: { [B]: cmp(['app/foo/page.tsx']) } as Parameters<typeof assessDisjointBehind>[0]['mainChangedFilesByBase'],
  }
  const withMain = (files: string[], extra: Record<string, unknown> = {}) => ({
    ...base,
    mainChangedFilesByBase: { [B]: cmp(files, extra) },
  })

  it('accepts: main changed only app/foo/page.tsx, the PR changed components/bar.tsx', () => {
    const v = assessDisjointBehind(base)
    expect(v.ok).toBe(true)
    expect(v).toMatchObject({ mainFiles: 1 })
  })

  it('counts the files of every base once', () => {
    const v = assessDisjointBehind({
      ...base,
      bases: [B, B2],
      mainChangedFilesByBase: { [B]: cmp(['app/a.tsx', 'app/b.tsx']), [B2]: cmp(['app/b.tsx']) },
    })
    expect(v).toMatchObject({ ok: true, mainFiles: 2 })
  })

  it.each([
    ['no policy at all', undefined],
    ['a policy that could not be read', { ok: false as const, reason: "main's pipeline config could not be read" }],
    ['a policy that says update', parseBehindPolicy('version: 1\nproject: test\nverify:\n  full: x\n  quick: y\nmerge:\n  behind_base: update\n')],
    ['an invalid policy', parseBehindPolicy('version: 1\nmerge: 3\n')],
  ])('refuses on %s', (_label, p) => {
    const v = assessDisjointBehind({ ...base, policy: p as never })
    expect(v.ok).toBe(false)
  })

  it('names the policy problem it was given', () => {
    const v = assessDisjointBehind({ ...base, policy: parseBehindPolicy('version: 1\nproject: test\nverify:\n  full: x\n  quick: y\n') })
    expect(v).toMatchObject({ ok: false })
    expect(v.why).toContain('merge.behind_base')
  })

  it.each([
    ['CONFLICTING', 'CLEAN'],
    ['UNKNOWN', 'CLEAN'],
    [undefined, 'CLEAN'],
    ['MERGEABLE', 'BEHIND'],
    ['MERGEABLE', 'DIRTY'],
    ['MERGEABLE', 'UNKNOWN'],
    ['MERGEABLE', undefined],
  ])('refuses when GitHub says mergeable=%s mergeStateStatus=%s', (mergeable, mergeStateStatus) => {
    expect(assessDisjointBehind({ ...base, mergeable, mergeStateStatus }).ok).toBe(false)
  })

  it.each(['CLEAN', 'HAS_HOOKS', 'UNSTABLE', 'BLOCKED'])('accepts mergeStateStatus %s', (mergeStateStatus) => {
    expect(assessDisjointBehind({ ...base, mergeStateStatus }).ok).toBe(true)
  })

  describe('shared paths', () => {
    it('refuses when main changed a file the PR changes', () => {
      const v = assessDisjointBehind(withMain(['components/bar.tsx']))
      expect(v).toMatchObject({ ok: false })
      expect(v.why).toContain('components/bar.tsx')
    })

    it('compares case-insensitively', () => {
      expect(assessDisjointBehind(withMain(['Components/Bar.tsx'])).ok).toBe(false)
    })

    it('compares after NFC normalisation', () => {
      const decomposed = 'components/café.tsx'
      const composed = 'components/café.tsx'
      expect(assessDisjointBehind({ ...withMain([decomposed]), prFiles: [composed] }).ok).toBe(false)
    })

    it('counts the old name of a file main renamed (the compare lists both names)', () => {
      expect(assessDisjointBehind(withMain(['components/new.tsx', 'components/bar.tsx'], { removed: ['components/bar.tsx'] })).ok).toBe(false)
    })

    it('counts the old name of a file the PR renamed (the PR list carries both names)', () => {
      expect(assessDisjointBehind({ ...withMain(['lib/old-name.ts']), prFiles: ['lib/new-name.ts', 'lib/old-name.ts'] }).ok).toBe(false)
    })
  })

  describe('main changed something that changes how the checks run', () => {
    it.each([
      ['package.json (a stale path)', 'package.json'],
      ['supabase/migrations/x.sql (a stale path)', 'supabase/migrations/20261101000000_x.sql'],
      ['scripts/x.mjs', 'scripts/x.mjs'],
      ['e2e/x.spec.ts', 'e2e/x.spec.ts'],
      ['.github/workflows/a.yml', '.github/workflows/a.yml'],
      ['.claude/pipeline.yml', '.claude/pipeline.yml'],
      ['scripts/verify.mjs', 'scripts/verify.mjs'],
      ['scripts/verify-sql-arms.mjs', 'scripts/verify-sql-arms.mjs'],
      ['.nvmrc', '.nvmrc'],
      ['a nested .tool-versions', 'tools/.tool-versions'],
      ['.gitattributes', '.gitattributes'],
      ['a verify.ci_proof_inputs entry', 'e2e/proof/spec.ts'],
      ['a stale path in another case', 'PACKAGE.JSON'],
    ])('refuses on %s', (_label, file) => {
      const v = assessDisjointBehind(withMain(['app/foo/page.tsx', file]))
      expect(v.ok).toBe(false)
      expect(v.why).toContain('changes how the checks run')
    })

    it('a verify.ci_proof_inputs entry is judged from the policy, not from a fixed list', () => {
      const none = { ok: true as const, stale: [], inputs: [] }
      expect(assessDisjointBehind({ ...withMain(['e2e/proof/spec.ts']), policy: none }).ok).toBe(true)
      const inputsOnly = { ok: true as const, stale: [], inputs: ['e2e/proof/**'] }
      const v = assessDisjointBehind({ ...withMain(['e2e/proof/spec.ts']), policy: inputsOnly })
      expect(v.ok).toBe(false)
      expect(v.why).toContain('e2e/proof/**')
    })
  })

  describe('main is not simply ahead, or the list is incomplete', () => {
    it('refuses a diverged compare', () => {
      expect(assessDisjointBehind(withMain(['app/a.tsx'], { status: 'diverged' })).ok).toBe(false)
    })

    it('refuses a truncated compare (300 files)', () => {
      const files = Array.from({ length: 300 }, (_, i) => `app/n${i}.tsx`)
      expect(assessDisjointBehind(withMain(files)).ok).toBe(false)
    })

    it('refuses a compare with no file list', () => {
      expect(assessDisjointBehind(withMain([], { files: null })).ok).toBe(false)
    })

    it('refuses when the removed paths are unknown', () => {
      const v = assessDisjointBehind(withMain(['app/a.tsx'], { removed: null }))
      expect(v.ok).toBe(false)
      expect(v.why).toContain('which files main removed')
    })

    it('refuses when the compare of one of two bases is missing', () => {
      const v = assessDisjointBehind({ ...base, bases: [B, B2], mainChangedFilesByBase: { [B]: cmp(['app/a.tsx']), [B2]: null } })
      expect(v.ok).toBe(false)
      expect(assessDisjointBehind({ ...base, bases: [B, B2], mainChangedFilesByBase: { [B]: cmp(['app/a.tsx']) } }).ok).toBe(false)
    })

    it('judges every base: a shared file under the second base refuses', () => {
      const v = assessDisjointBehind({
        ...base,
        bases: [B, B2],
        mainChangedFilesByBase: { [B]: cmp(['app/a.tsx']), [B2]: cmp(['components/bar.tsx']) },
      })
      expect(v.ok).toBe(false)
    })

    it('refuses with no stale base to judge', () => {
      expect(assessDisjointBehind({ ...base, bases: [] }).ok).toBe(false)
    })

    it('refuses an empty PR list and one at GitHub\'s cap', () => {
      expect(assessDisjointBehind({ ...base, prFiles: [] }).ok).toBe(false)
      const capped = Array.from({ length: PR_FILES_CAP }, (_, i) => `components/n${i}.tsx`)
      expect(assessDisjointBehind({ ...base, prFiles: capped }).ok).toBe(false)
      expect(assessDisjointBehind({ ...base, prFiles: capped.slice(1) }).ok).toBe(true)
    })
  })

  describe('main removed a directory the PR ADDS a file into (4b, exact; #1698)', () => {
    const removal = (removed: string[]) => withMain(removed, { removed })
    // The PR adds `added` (so it also changes them); `modified` files exist on main and are only edited.
    const pr = (added: string[], modified: string[] = []) => ({ prFiles: [...added, ...modified], prAdded: added })
    // `exists` answers dirExistsAtTip; every call is recorded in `calls`.
    const run = (
      removed: string[],
      added: string[],
      exists: ((dir: string) => unknown) | null = () => true, // null = dirExistsAtTip not supplied
      modified: string[] = [],
    ) => {
      const calls: string[] = []
      const dirExistsAtTip = exists ? (dir: string) => (calls.push(dir), exists(dir)) : undefined
      const v = assessDisjointBehind({ ...removal(removed), ...pr(added, modified), dirExistsAtTip } as never)
      return { v, calls }
    }

    it('accepts: main removed app/a/x.ts, the PR adds app/b/new.ts, and app still exists at main\'s tip (was refused: same top-level dir)', () => {
      const { v, calls } = run(['app/a/x.ts'], ['app/b/new.ts'], (d) => d === 'app')
      expect(v.ok).toBe(true)
      expect(calls).toEqual(['app']) // app/a is not an ancestor of the added file; app (it holds the removal) is the only candidate
    })

    it('refuses app/b/new.ts when main emptied app itself (the one candidate)', () => {
      const { v, calls } = run(['app/a/x.ts'], ['app/b/new.ts'], () => false)
      expect(v.ok).toBe(false)
      expect(v.why).toContain('emptying app/')
      expect(calls).toEqual(['app'])
    })

    it('accepts a PR that only MODIFIES app/b/y.ts although main removed app/a/x.ts', () => {
      const { v, calls } = run(['app/a/x.ts'], [], null, ['app/b/y.ts'])
      expect(v.ok).toBe(true)
      expect(calls).toEqual([])
    })

    it('refuses when main emptied the directory the PR adds into, naming the removed file and the directory', () => {
      const { v, calls } = run(['app/a/sub/x.ts'], ['app/a/new.ts'], () => false)
      expect(v.ok).toBe(false)
      expect(v.why).toContain('app/a/sub/x.ts')
      expect(v.why).toContain('emptying app/a/')
      expect(v.why).toContain('app/a/new.ts')
      expect(calls).toEqual(['app/a'])
    })

    it('accepts the same shape when the directory still exists at main\'s tip', () => {
      const { v, calls } = run(['app/a/sub/x.ts'], ['app/a/new.ts'], () => true)
      expect(v.ok).toBe(true)
      expect(calls).toEqual(['app/a'])
    })

    it('looks up the DEEPEST ancestor with a removal under it, only (app/a/b, not app or app/a)', () => {
      const { v, calls } = run(['app/a/b/x.ts'], ['app/a/b/c/new.ts'], () => true)
      expect(v.ok).toBe(true)
      expect(calls).toEqual(['app/a/b'])
    })

    it('uses a shallower candidate when the removal is only under a shallower ancestor (ancestor case)', () => {
      const { v, calls } = run(['app/x.ts'], ['app/a/sub/deep/new.ts'], (d) => d !== 'app')
      expect(v.ok).toBe(false)
      expect(calls).toEqual(['app'])
    })

    it('refuses when the common ancestor of a removal under a SIBLING directory is gone', () => {
      const { v, calls } = run(['app/a/sub/x.ts'], ['app/a/other/new.ts'], () => false)
      expect(v.ok).toBe(false)
      expect(calls).toEqual(['app/a'])
    })

    it.each([
      ['null', () => null],
      ['undefined', () => undefined],
      ['a string', () => 'yes'],
      ['throws', () => { throw new Error('boom: HTTP 502') }],
    ])('refuses when the lookup is unreadable (%s)', (_name, exists) => {
      const { v } = run(['app/a/x.ts'], ['app/a/new.ts'], exists as never)
      expect(v.ok).toBe(false)
      expect(v.why).toContain('could not read whether app/a/ still exists')
    })

    it('refuses when dirExistsAtTip is absent or not a function but a directory needs checking', () => {
      expect(run(['app/a/x.ts'], ['app/a/new.ts'], null).v.ok).toBe(false)
      const v = assessDisjointBehind({ ...removal(['app/a/x.ts']), ...pr(['app/a/new.ts']), dirExistsAtTip: 'nope' } as never)
      expect(v.ok).toBe(false)
    })

    it('never calls dirExistsAtTip, nor needs it, when no removal is under an ancestor of an added file', () => {
      const { v, calls } = run(['app/a/x.ts'], ['lib/y.ts'])
      expect(v.ok).toBe(true)
      expect(calls).toEqual([])
      expect(run(['app/a/x.ts'], ['lib/y.ts'], null).v.ok).toBe(true)
    })

    it('compares whole segments: app is not apps', () => {
      expect(run(['apps/x/y.ts'], ['app/new.ts'], null).v.ok).toBe(true)
      expect(run(['app/x/y.ts'], ['apps/new.ts'], null).v.ok).toBe(true)
    })

    it('finds the candidate through the case / NFC fold, and looks up the PR\'s own spelling', () => {
      const a = run(['App/A/x.ts'], ['app/a/new.ts'], () => false)
      expect(a.v.ok).toBe(false)
      expect(a.calls).toEqual(['app/a'])
      const b = run(['café/x.ts'], ['café/new.ts'], () => true)
      expect(b.v.ok).toBe(true)
      expect(b.calls).toEqual(['café'])
    })

    it('looks up each distinct candidate once (two added files in one directory: one call)', () => {
      const { v, calls } = run(['app/a/x.ts'], ['app/a/n1.ts', 'app/a/n2.ts', 'app/a/sub/n3.ts'], () => true)
      expect(v.ok).toBe(true)
      expect(calls).toEqual(['app/a'])
    })

    it('refuses more than DIR_LOOKUP_CAP distinct directories, accepts exactly the cap', () => {
      const dirs = (n: number) => Array.from({ length: n }, (_, i) => `d${i}`)
      const over = dirs(DIR_LOOKUP_CAP + 1)
      const r = run(over.map((d) => `${d}/x.ts`), over.map((d) => `${d}/new.ts`), () => true)
      expect(r.v.ok).toBe(false)
      expect(r.v.why).toContain('too many directories')
      const atCap = dirs(DIR_LOOKUP_CAP)
      const ok = run(atCap.map((d) => `${d}/x.ts`), atCap.map((d) => `${d}/new.ts`), () => true)
      expect(ok.v.ok).toBe(true)
      expect(ok.calls).toHaveLength(DIR_LOOKUP_CAP)
    })

    it('accepts a root-level added file whatever main removed', () => {
      expect(run(['app/a/sub/x.ts', 'lib/z.ts'], ['NEW.md'], null).v.ok).toBe(true)
    })

    it('ignores a root-level removal (the root cannot be removed) and a root-level added file', () => {
      expect(run(['OLD.md'], ['components/new.tsx'], null).v.ok).toBe(true)
      expect(run(['components/old.tsx'], ['NEW.md'], null).v.ok).toBe(true)
    })

    it('refuses a PR rename INTO an emptied directory (the new name is an added path)', () => {
      const calls: string[] = []
      const v = assessDisjointBehind({
        ...removal(['lib/gone/x.ts']),
        prFiles: ['lib/gone/moved.ts', 'lib/elsewhere/old.ts'],
        prAdded: ['lib/gone/moved.ts'],
        dirExistsAtTip: (d: string) => (calls.push(d), false),
      } as never)
      expect(v.ok).toBe(false)
      expect(calls).toEqual(['lib/gone'])
    })

    it('does not count the OLD name of a PR rename as an added path', () => {
      const v = assessDisjointBehind({
        ...removal(['lib/old/x.ts']),
        prFiles: ['components/new/moved.ts', 'lib/old/moved.ts'],
        prAdded: ['components/new/moved.ts'],
      })
      expect(v.ok).toBe(true)
    })

    it('treats a file main renamed away (old name in the removed list) as a removal', () => {
      const { v, calls } = run(['components/old.tsx'], ['components/other.tsx'], () => false)
      expect(v.ok).toBe(false)
      expect(calls).toEqual(['components'])
    })

    it.each([null, undefined])('refuses when the PR\'s added-file list could not be read (%s)', (prAdded) => {
      const v = assessDisjointBehind({ ...removal(['lib/old.ts']), prFiles: ['components/new.tsx'], prAdded: prAdded as never })
      expect(v.ok).toBe(false)
      expect(v.why).toContain('which of the PR')
    })

    it('refuses an unreadable added list even when main removed nothing (doubt = refusal)', () => {
      expect(assessDisjointBehind({ ...base, prAdded: null }).ok).toBe(false)
    })

    it('looks at every added file, not just the first', () => {
      const { v, calls } = run(['lib/old.ts'], ['components/new.tsx', 'lib/other.ts'], () => false)
      expect(v.ok).toBe(false)
      expect(calls).toEqual(['lib'])
    })
  })
})
