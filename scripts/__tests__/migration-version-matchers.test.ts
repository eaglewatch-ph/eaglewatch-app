// Unit test for the migration-version guard's matchers
// (`scripts/lib/migration-version-matchers.mjs`, used by `npm run lint:migrations`).
//
// **Why this file exists: this guard's failure mode is silent.** The supabase
// CLI keys `schema_migrations` on the leading digits before the first `_`, so
// a parser that under-matches doesn't throw — it just stops reporting a real
// collision, and the guard prints the same cheerful
// `✓ N migrations, all versions unique and well-formed` either way. That is
// literally how 31 duplicate stamps piled up over ~6 weeks undetected.
//
// So the assertions below are mostly NEGATIVE — filenames that must NOT be
// grandfathered, must NOT dedupe, must NOT pass as 14 digits — because a
// happy-path test would not have caught that.

import { describe, it, expect } from 'vitest'
import {
  VERSION_PREFIX,
  LEGACY_NUMBERED,
  parseVersion,
  analyzeFilenames,
  compareWithMain,
  formatMainComparison,
  compareWithOpenPrs,
  formatOpenPrComparison,
  nextFreeStamp,
} from '../lib/migration-version-matchers.mjs'

describe('parseVersion / VERSION_PREFIX', () => {
  it('captures the 14-digit stamp of a well-formed filename', () => {
    expect(parseVersion('20260101120000_add_widgets.sql')).toBe('20260101120000')
  })

  it('is greedy over digits but stops at the first underscore', () => {
    // Regression lead: `[0-9]+` is greedy, so it is worth pinning that it
    // does NOT run past the first `_` into `120000` as well. For the
    // split-form shape it captures only the date half.
    expect(parseVersion('20260101_120000_add_widgets.sql')).toBe('20260101')
    expect(VERSION_PREFIX.exec('20260101_120000_add_widgets.sql')?.[1]).toHaveLength(8)
  })

  it('returns null when there is no leading version at all', () => {
    expect(parseVersion('add_widgets.sql')).toBeNull()
    expect(parseVersion('README.sql')).toBeNull()
  })

  it('returns null for a name that is only digits with no underscore', () => {
    // No `_` anywhere means VERSION_PREFIX (which requires a trailing `_`)
    // never matches — this must fall into the "no leading version" bucket,
    // not silently parse as a versionless-but-fine filename.
    expect(parseVersion('20260101120000.sql')).toBeNull()
  })
})

describe('LEGACY_NUMBERED — every boundary of the hand-rolled range', () => {
  it('grandfathers 000_ through 045_', () => {
    for (const f of ['000_bootstrap.sql', '004_x.sql', '009_x.sql', '030_x.sql', '039_x.sql', '040_x.sql', '045_enable_realtime.sql']) {
      expect(LEGACY_NUMBERED.test(f)).toBe(true)
    }
  })

  it('does NOT grandfather 046_, 050_, or 099_', () => {
    // Classic off-by-one: 046_ is one past the documented ceiling.
    for (const f of ['046_x.sql', '050_x.sql', '099_x.sql']) {
      expect(LEGACY_NUMBERED.test(f)).toBe(false)
    }
  })

  it('does NOT grandfather a 4-digit look-alike (0451_)', () => {
    // "045" is a legal legacy prefix, but the character right after it here
    // is another digit, not `_` — the whole point of anchoring on the
    // underscore is that this must NOT be mistaken for 045_.
    expect(LEGACY_NUMBERED.test('0451_x.sql')).toBe(false)
  })
})

describe('analyzeFilenames — duplicates', () => {
  it('reports two files sharing a 14-digit stamp as a duplicate', () => {
    const problems = analyzeFilenames([
      '20260101120000_add_widgets.sql',
      '20260101120000_add_gadgets.sql',
    ])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('duplicate version 20260101120000')
    // The message must name BOTH files, not just the second one.
    expect(problems[0]).toContain('add_widgets.sql')
    expect(problems[0]).toContain('add_gadgets.sql')
  })

  it('does NOT report two adjacent-but-different stamps', () => {
    const problems = analyzeFilenames([
      '20260101120000_add_widgets.sql',
      '20260101120001_add_gadgets.sql',
    ])
    expect(problems).toEqual([])
  })

  it('judges files in the order given (CLI sort order), naming the first-seen file first', () => {
    // The guard passes files pre-sorted; analyzeFilenames must not re-sort or
    // otherwise decouple "first reported" from "first applied".
    const problems = analyzeFilenames([
      '20260101120000_b_second_alphabetically.sql',
      '20260101120000_a_first_alphabetically.sql',
    ])
    expect(problems[0]).toContain(
      '"20260101120000_b_second_alphabetically.sql" and "20260101120000_a_first_alphabetically.sql"',
    )
  })
})

describe('analyzeFilenames — split-form (wrong-length) versions', () => {
  it('flags the split-form YYYYMMDD_HHMMSS_name.sql shape as wrong-length', () => {
    const problems = analyzeFilenames(['20260101_120000_add_widgets.sql'])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('version "20260101" is 8 digits, expected 14')
  })

  it('pins the actual failure mode: two same-day split-form files collide on the same version key', () => {
    // This is the bug this guard exists to catch pre-migration-apply: both
    // files parse to version "20260101" (the date half only), so they are a
    // DUPLICATE even though their times differ and neither filename repeats.
    const problems = analyzeFilenames([
      '20260101_090000_morning_migration.sql',
      '20260101_150000_afternoon_migration.sql',
    ])
    const duplicate = problems.find((p) => p.startsWith('duplicate version 20260101:'))
    expect(duplicate).toBeDefined()
    expect(duplicate).toContain('morning_migration.sql')
    expect(duplicate).toContain('afternoon_migration.sql')
    // Both also individually fail the length check — 3 problems total.
    expect(problems).toHaveLength(3)
  })
})

describe('analyzeFilenames — no leading version', () => {
  it('reports a filename with no leading version prefix at all', () => {
    const problems = analyzeFilenames(['add_widgets_no_stamp.sql'])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toBe(
      'add_widgets_no_stamp.sql: no leading version prefix (expected YYYYMMDDHHMMSS_name.sql)',
    )
  })
})

describe('analyzeFilenames — wrong digit counts', () => {
  it('reports a digits-only filename (no underscore) as having no version', () => {
    const problems = analyzeFilenames(['20260101120000.sql'])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('no leading version prefix')
  })

  it('reports a 13-digit stamp with the right digit count in the message', () => {
    const problems = analyzeFilenames(['2026010112000_missing_a_digit.sql'])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('version "2026010112000" is 13 digits, expected 14')
  })

  it('reports a 15-digit stamp with the right digit count in the message', () => {
    const problems = analyzeFilenames(['202601011200001_extra_digit.sql'])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('version "202601011200001" is 15 digits, expected 14')
  })
})

describe('analyzeFilenames — legacy exemption is length-only, not duplicate-only', () => {
  it('a well-formed legacy-numbered file produces no problems', () => {
    expect(analyzeFilenames(['000_bootstrap.sql'])).toEqual([])
    expect(analyzeFilenames(['045_enable_realtime.sql'])).toEqual([])
  })

  it('two files reusing the same legacy prefix still collide on duplicate, despite the length exemption', () => {
    const problems = analyzeFilenames(['012_first.sql', '012_second.sql'])
    // Exactly one problem: the duplicate. Neither gets a length complaint —
    // that is the exemption working as intended — but the duplicate check is
    // NOT exempted.
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('duplicate version 012')
    expect(problems[0]).toContain('012_first.sql')
    expect(problems[0]).toContain('012_second.sql')
  })
})

// Comparison with origin/main (the guard's second half, #2220): a branch whose new migration reuses a version main already has FAILS (the
// replay would hit schema_migrations_pkey 23505 once merged); one that merely sorts below main's newest only WARNS (it applies out of order on
// a replay, which can be fine, and a stale branch is the usual cause).
describe('compareWithMain', () => {
  const main = ['20261201100000_a.sql', '20261205100000_b.sql', '20261210100000_newest.sql']

  it('a clean branch (new file above main newest, nothing else) reports nothing', () => {
    expect(compareWithMain({ added: ['20261211100000_mine.sql'], main })).toEqual({ duplicates: [], older: [], otherBranch: [] })
  })

  it('a duplicate: an added file reuses the version of a different main file (both names reported)', () => {
    const r = compareWithMain({ added: ['20261205100000_mine.sql'], main })
    expect(r.duplicates).toEqual([{ version: '20261205100000', file: '20261205100000_mine.sql', mainFile: '20261205100000_b.sql', newestFile: '20261210100000_newest.sql' }])
    // a duplicate is not also reported as merely older
    expect(r.older).toEqual([])
  })

  it('older than main\'s newest (and not a duplicate): a warning entry naming main\'s newest file', () => {
    const r = compareWithMain({ added: ['20261203100000_mine.sql'], main })
    expect(r.duplicates).toEqual([])
    expect(r.older).toEqual([{ version: '20261203100000', file: '20261203100000_mine.sql', newestFile: '20261210100000_newest.sql' }])
  })

  it('a version equal to main\'s newest under a different name is a duplicate, not older', () => {
    const r = compareWithMain({ added: ['20261210100000_other.sql'], main })
    expect(r.duplicates).toHaveLength(1)
    expect(r.older).toEqual([])
  })

  it('the same filename on both sides is neither a duplicate nor older (it is not an added file)', () => {
    const r = compareWithMain({ added: ['20261205100000_b.sql'], main })
    expect(r).toEqual({ duplicates: [], older: [], otherBranch: [] })
  })

  it('another branch: a file not on main with the same version as an added file under a different name is a warning entry', () => {
    const r = compareWithMain({
      added: ['20261211100000_mine.sql'],
      main,
      branches: {
        'origin/agent/other': ['20261211100000_theirs.sql', '20261201100000_a.sql'],
        'origin/agent/clean': ['20261212100000_unrelated.sql'],
      },
    })
    expect(r.otherBranch).toEqual([{ branch: 'origin/agent/other', version: '20261211100000', file: '20261211100000_theirs.sql', ours: '20261211100000_mine.sql' }])
    expect(r.duplicates).toEqual([])
  })

  it('another branch: the same filename (our own pushed copy) and files that are on main are not clashes', () => {
    const r = compareWithMain({
      added: ['20261211100000_mine.sql'],
      main,
      branches: { 'origin/agent/me': ['20261211100000_mine.sql'], 'origin/agent/old': ['20261205100000_b.sql'] },
    })
    expect(r.otherBranch).toEqual([])
  })

  it('files with no parseable version are ignored here (analyzeFilenames reports them)', () => {
    expect(compareWithMain({ added: ['notes.sql'], main: ['readme.sql', ...main] })).toEqual({ duplicates: [], older: [], otherBranch: [] })
  })

  it('an empty main has no newest: nothing is older', () => {
    expect(compareWithMain({ added: ['20261211100000_mine.sql'], main: [] })).toEqual({ duplicates: [], older: [], otherBranch: [] })
  })

  it('compares versions numerically, so a legacy 3-digit prefix is not "newer" than a 14-digit stamp', () => {
    expect(compareWithMain({ added: ['20261211100000_mine.sql'], main: ['045_legacy.sql'] }).older).toEqual([])
    expect(compareWithMain({ added: ['046_x.sql'], main: ['20261211100000_a.sql'] }).older).toHaveLength(1)
  })
})

describe('formatMainComparison', () => {
  it('a duplicate names BOTH files and says to renumber above main\'s newest; an older file only warns', () => {
    const main = ['20261205100000_b.sql', '20261210100000_newest.sql']
    const out = formatMainComparison(compareWithMain({ added: ['20261205100000_mine.sql', '20261203100000_low.sql'], main }))
    expect(out.errors).toHaveLength(1)
    expect(out.errors[0]).toContain('20261205100000_mine.sql')
    expect(out.errors[0]).toContain('20261205100000_b.sql')
    expect(out.errors[0]).toMatch(/renumber/i)
    expect(out.errors[0]).toContain('20261210100000_newest.sql')
    expect(out.warnings).toHaveLength(1)
    expect(out.warnings[0]).toMatch(/^WARNING/)
    expect(out.warnings[0]).toContain('20261203100000_low.sql')
    expect(out.warnings[0]).toContain('20261210100000_newest.sql')
  })

  it('another-branch clashes are warnings only and name the branch and the file', () => {
    const out = formatMainComparison(
      compareWithMain({ added: ['20261211100000_mine.sql'], main: ['20261210100000_n.sql'], branches: { 'origin/agent/other': ['20261211100000_theirs.sql'] } }),
    )
    expect(out.errors).toEqual([])
    expect(out.warnings).toHaveLength(1)
    expect(out.warnings[0]).toContain('origin/agent/other')
    expect(out.warnings[0]).toContain('20261211100000_theirs.sql')
  })
})

// #2250: a stamp another OPEN PR already uses is invisible to main until that PR merges, so two PRs pick the same stamp and the second one
// to merge breaks `supabase db reset` (schema_migrations_pkey 23505). Seen 3 times in 3 days (#2141, #2223 twice).
describe('compareWithOpenPrs / formatOpenPrComparison', () => {
  const M = 'supabase/migrations/'
  const main = ['20261201100000_a.sql', '20261205100000_b.sql']
  const pr = (number: number, headRefName: string, ...names: string[]) => ({ number, headRefName, files: names.map((n) => ({ path: n.includes('/') ? n : M + n })) })

  it('a stamp used by another open PR fails, names that PR and file, and suggests a stamp free on main AND in every open PR', () => {
    const openPrs = [pr(2210, 'agent/x', '20261207100000_theirs.sql'), pr(2194, 'agent/y', '20261207100100_also.sql'), pr(2214, 'agent/z', 'app/page.tsx')]
    const out = formatOpenPrComparison(compareWithOpenPrs({ added: ['20261207100000_mine.sql'], main, openPrs, own: { number: 2223 } }))
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('20261207100000_mine.sql')
    expect(out[0]).toContain('20261207100000_theirs.sql')
    expect(out[0]).toContain('#2210')
    expect(out[0]).toContain('20261207100200_mine.sql') // :01 is taken by #2194, so the suggestion skips to :02
  })

  it('the PR being checked is never its own clash (by number or by branch), and a different stamp is fine', () => {
    const openPrs = [pr(2223, 'agent/own', '20261207100000_mine.sql'), pr(2210, 'agent/x', '20261208100000_theirs.sql')]
    expect(compareWithOpenPrs({ added: ['20261207100000_mine.sql'], main, openPrs, own: { number: 2223 } }).clashes).toEqual([])
    expect(compareWithOpenPrs({ added: ['20261207100000_mine.sql'], main, openPrs, own: { headRefName: 'agent/own' } }).clashes).toEqual([])
    expect(formatOpenPrComparison(compareWithOpenPrs({ added: ['20261207100000_mine.sql'], main, openPrs: [openPrs[1]], own: { number: 1 } }))).toEqual([])
  })

  it('another PR merely editing a migration that is already on main is not a clash', () => {
    const openPrs = [pr(2210, 'agent/x', '20261205100000_b.sql')]
    expect(compareWithOpenPrs({ added: ['20261205100000_mine.sql'], main, openPrs, own: {} }).clashes).toEqual([])
  })

  it('another open PR carrying the SAME migration file (stacked branch, cherry-pick) is not a clash: one file lands, no duplicate version', () => {
    const openPrs = [pr(2210, 'agent/x', '20261207100000_mine.sql')]
    expect(compareWithOpenPrs({ added: ['20261207100000_mine.sql'], main, openPrs, own: { number: 2223 } }).clashes).toEqual([])
  })

  it('two clashing migrations are not both told to take the same next free stamp', () => {
    const openPrs = [pr(2210, 'agent/x', '20261207100000_x.sql', '20261207100100_y.sql')]
    const out = formatOpenPrComparison(compareWithOpenPrs({ added: ['20261207100000_a.sql', '20261207100100_b.sql'], main, openPrs, own: { number: 2223 } }))
    expect(out).toHaveLength(2)
    expect(out[0]).toContain('20261207100200_a.sql')
    expect(out[1]).toContain('20261207100300_b.sql')
  })

  it('one migration clashing with two open PRs gets the same suggested stamp on both lines', () => {
    const openPrs = [pr(2210, 'agent/x', '20261207100000_x.sql'), pr(2211, 'agent/z', '20261207100000_z.sql')]
    const out = formatOpenPrComparison(compareWithOpenPrs({ added: ['20261207100000_a.sql'], main, openPrs, own: { number: 2223 } }))
    expect(out).toHaveLength(2)
    expect(out[0]).toContain('"20261207100100_a.sql"')
    expect(out[1]).toContain('"20261207100100_a.sql"')
  })

  it('nextFreeStamp rolls over the hour and skips every taken stamp; a non-14-digit version has no suggestion', () => {
    expect(nextFreeStamp('20261207105900', new Set(['20261207105900', '20261207110000']))).toBe('20261207110100')
    expect(nextFreeStamp('20261207', new Set())).toBeNull()
  })
})
