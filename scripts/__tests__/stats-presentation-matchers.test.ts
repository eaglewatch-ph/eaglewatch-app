// Tests for the presentation-contract guard's matchers
// (`scripts/lib/stats-presentation-matchers.mjs` / `npm run lint:presentation`).
//
// The discipline these rows follow is the one in the eaglewatch-static-guards
// skill: a matcher that matches nothing prints a clean run, so every shape is
// exercised THREE ways —
//
//   CONTROL   the ordinary spelling IS seen. Without it a zero result proves
//             nothing at all.
//   HIDDEN    the exempt spelling produces NO finding.
//   TRAILING  a real offender written AFTER the exempt one is still caught, so
//             an exemption cannot swallow the rest of the file.
//
// ADD A ROW, never a one-off test. The row tables below are the interface.

import { describe, it, expect } from 'vitest'
import { roleImgFindings, srOnlyStateFindings, bandRangeFindings, nullInAriaLabelFindings, parseBandRange, endOfOpeningTag, stripComments, parseRoundedDisplayFields, roundedThresholdFindings, definesCiStatsRpc, isCiStatsConsumer, KNOWN_ROUNDED_FIELDS } from '../lib/stats-presentation-matchers.mjs'

/** A real offender, appended to a fixture to prove an exemption did not
 *  terminate the scan. */
const TRAILER = `
      <div role="img" aria-label="trailing">
        <button type="button" onClick={() => go()}>x</button>
      </div>`

type Row = { name: string; control: string; hidden: string }

/** Shapes that ARE violations (control) paired with the legal spelling that is
 *  NOT (hidden). */
const ROLE_IMG_FAMILY: Row[] = [
  {
    name: 'a plain button inside the subtree',
    control: `<div role="img" aria-label="a, b"><button type="button">x</button></div>`,
    hidden: `<div><button type="button">x</button></div>`,
  },
  {
    name: 'the reference shape — role on a self-closing leaf',
    control: `<div role="img" aria-label="x"><button>y</button></div>`,
    hidden: `<button type="button"><svg role="img" aria-label="42 percent" viewBox="0 0 64 64" /></button>`,
  },
  {
    name: 'role on a leaf svg whose own children are not interactive',
    control: `<div role="img" aria-label="x"><a href="/y">y</a></div>`,
    hidden: `<button type="button"><svg role="img" aria-label="g"><circle cx="1" /><text>9</text></svg></button>`,
  },
  {
    name: 'a template-literal aria-label with a nested arrow and quotes',
    // This exact shape defeated the first scanner: `${…}` inside a backtick
    // pushed brace depth that never unwound, so the tag never "ended".
    control: '<div role="img" aria-label={rows.map((r) => `${r.n} ${fmt(r.x)}`).join(\', \')}><button>z</button></div>',
    hidden: '<div aria-label={rows.map((r) => `${r.n} ${fmt(r.x)}`).join(\', \')}><button>z</button></div>',
  },
  {
    name: 'a Link (renders an anchor) inside the subtree',
    control: `<div role="img" aria-label="scatter">{p.map((x) => <Link key={x.id} href={\`/i/\${x.id}\`} />)}</div>`,
    hidden: `<div>{p.map((x) => <Link key={x.id} href={\`/i/\${x.id}\`} />)}</div>`,
  },
  {
    name: 'onClick on the role="img" element itself',
    control: `<div role="img" aria-label="bar" onClick={() => pick()} />`,
    hidden: `<div role="img" aria-label="bar" />`,
  },
  {
    name: 'a comment that MENTIONS role="img" is not one',
    control: `<div role="img" aria-label="x"><button>y</button></div>`,
    hidden: `{/* No role="img" here: it would swallow the button below. */}\n<div><button>y</button></div>`,
  },
  {
    name: 'an explicit opt-out with a reason',
    control: `<div role="img" aria-label="x"><button>y</button></div>`,
    hidden: `{/* presentation-ok: the button is aria-hidden and duplicated below */}\n<div role="img" aria-label="x"><button>y</button></div>`,
  },
]

describe('roleImgFindings', () => {
  for (const row of ROLE_IMG_FAMILY) {
    it(`CONTROL — sees ${row.name}`, () => {
      expect(roleImgFindings(row.control).length).toBeGreaterThan(0)
    })
    it(`HIDDEN — accepts the legal spelling of ${row.name}`, () => {
      expect(roleImgFindings(row.hidden)).toEqual([])
    })
    it(`TRAILING — a real offender after ${row.name} is still caught`, () => {
      const f = roleImgFindings(`${row.hidden}\n${TRAILER}`)
      expect(f.length).toBe(1)
      expect(f[0].kind).toBe('interactive-descendant')
    })
  }

  it('names WHICH interactive element it found, so the fix is obvious', () => {
    const f = roleImgFindings(`<div role="img" aria-label="x"><Link href="/a" /></div>`)
    expect(f[0].what).toBe('<Link>')
  })

  it('a bare opt-out with no reason silences nothing', () => {
    const src = `{/* presentation-ok: */}\n<div role="img" aria-label="x"><button>y</button></div>`
    expect(roleImgFindings(src).length).toBe(1)
  })

  it('an unreadable element is REPORTED, never silently skipped', () => {
    // No closing </div>: "I could not parse this" must not look like "this is fine".
    const f = roleImgFindings(`<div role="img" aria-label="x"><button>y</button>`)
    expect(f[0].kind).toBe('unparseable-element')
  })
})

describe('endOfOpeningTag — the part a line regex cannot do', () => {
  const cases: [string, string][] = [
    ['a plain tag', `<div className="a">`],
    ['a greater-than inside a string', `<div title="a > b">`],
    ['an arrow function in an attribute', `<div onClick={() => go()}>`],
    ['a template literal with an interpolation', '<div aria-label={`${a} and ${b}`}>'],
    ['nested quotes inside an interpolation', '<div aria-label={`${x.map((r) => r.n).join(", ")}`}>'],
    ['an escaped quote', `<div title="say \\"hi\\"">`],
  ]
  for (const [name, tag] of cases) {
    it(`ends the tag correctly: ${name}`, () => {
      const r = endOfOpeningTag(tag, 0)
      expect(r).not.toBeNull()
      expect(r!.end).toBe(tag.length - 1)
    })
  }

  it('reports self-closing separately', () => {
    expect(endOfOpeningTag(`<svg role="img" />`, 0)!.selfClosing).toBe(true)
    expect(endOfOpeningTag(`<svg role="img">`, 0)!.selfClosing).toBe(false)
  })
})

describe('stripComments', () => {
  it('blanks a line comment but keeps the line count', () => {
    expect(stripComments('a\n// b\nc').split('\n').length).toBe(3)
  })
  it('does NOT blank a // inside a string — it is not a comment', () => {
    expect(stripComments(`const u = 'http://x'`)).toContain('http://x')
  })
})

describe('srOnlyStateFindings', () => {
  it('CONTROL — sees a serialized view key rendered into sr-only text', () => {
    expect(srOnlyStateFindings(`<p className="sr-only">{serializeView(view)}</p>`).length).toBe(1)
    expect(srOnlyStateFindings(`<p className="sr-only">{serializeCiView(view)}</p>`).length).toBe(1)
  })
  it('HIDDEN — a data- attribute is the fix, not a finding', () => {
    expect(srOnlyStateFindings(`<div hidden data-ci-view={serializeCiView(view) ?? undefined} />`)).toEqual([])
  })
  it('HIDDEN — an ordinary sentence in sr-only is fine', () => {
    expect(srOnlyStateFindings(`<p className="sr-only">Loading this card…</p>`)).toEqual([])
  })
  it('TRAILING — a real one after the fixed one is still caught', () => {
    const src = `<div hidden data-ci-view={serializeCiView(a)} />\n<p className="sr-only">{serializeView(b)}</p>`
    expect(srOnlyStateFindings(src).length).toBe(1)
  })
})

describe('nullInAriaLabelFindings — arm 4', () => {
  const kinds = (src: string) => nullInAriaLabelFindings(src).map((v) => v.kind)
  const whats = (src: string) => nullInAriaLabelFindings(src).map((v) => v.what)

  // The exact shape the 2026-09-14 review named, and the one its hand-fix left
  // behind in the very same label. Both are verified against that file's real
  // pre-fix source in the guard's own positive-control run, not only here.
  it('CONTROL — a chain the file guards elsewhere, interpolated bare', () => {
    const src = [
      "const label = r.name ?? 'SA'",
      '<div aria-label={rows.map((r) => `${r.name} ${r.agency_med}`).join(", ")} />',
      'const med = r.agency_med ?? 0',
    ].join('\n')
    expect(whats(src)).toEqual(['r.name', 'r.agency_med'])
  })
  it('CONTROL — a `||` fallback is the same admission as `??`', () => {
    const src = ['const t = row.title || "untitled"', '<i aria-label={`Open ${row.title}`} />'].join('\n')
    expect(whats(src)).toEqual(['row.title'])
  })
  it('CONTROL — a label built by a helper call still has its holes read', () => {
    const src = ['const n = x.site ?? "—"', '<b aria-label={[`at ${x.site}`, "now"].join(" ")} />'].join('\n')
    expect(whats(src)).toEqual(['x.site'])
  })

  it('HIDDEN — the fix is applying the fallback in the label too', () => {
    const src = ["const label = r.name ?? 'SA'", "<div aria-label={`${r.name ?? 'SA'} ok`} />"].join('\n')
    expect(nullInAriaLabelFindings(src)).toEqual([])
  })
  it('HIDDEN — a chain the file never guards is not this rule to enforce', () => {
    expect(nullInAriaLabelFindings('<div aria-label={`${r.name} ok`} />')).toEqual([])
  })
  // The four false positives that a bare-identifier version produced across the
  // tree. `const n = … ?? 0` settles n's nullability at its definition; a
  // one-letter loop variable collides with any unrelated fallback in the file.
  it('HIDDEN — a bare identifier is out of scope, however it was defined', () => {
    const src = ['const n = byDay.get(d) ?? 0', '<button aria-label={`${d}: ${n} CIs`} />'].join('\n')
    expect(nullInAriaLabelFindings(src)).toEqual([])
  })
  it('HIDDEN — a loop index that shares a letter with an unrelated fallback', () => {
    const src = ['const label = emptyText ?? fallback', '<i aria-label={`Rate ${n} of 5`} />'].join('\n')
    expect(nullInAriaLabelFindings(src)).toEqual([])
  })
  it('HIDDEN — a longer chain is not matched by a shorter one that IS guarded', () => {
    const src = ['const e = r.profile ?? {}', '<i aria-label={`Select ${r.profileEmail}`} />'].join('\n')
    expect(nullInAriaLabelFindings(src)).toEqual([])
  })
  it('HIDDEN — a commented-out label is not a label', () => {
    const src = ["const label = r.name ?? 'SA'", '// <div aria-label={`${r.name} ok`} />'].join('\n')
    expect(nullInAriaLabelFindings(src)).toEqual([])
  })
  it('HIDDEN — presentation-ok with a reason opts out', () => {
    const src = ["const label = r.name ?? 'SA'", '// presentation-ok: the map guarantees a name here', '<div aria-label={`${r.name} ok`} />'].join('\n')
    expect(nullInAriaLabelFindings(src)).toEqual([])
  })
  it('HIDDEN — a non-template attribute value: React drops a null attribute', () => {
    const src = ["const label = r.name ?? 'SA'", '<div aria-label={r.name} />'].join('\n')
    expect(nullInAriaLabelFindings(src)).toEqual([])
  })
  it('an aria-label whose braces do not balance is REPORTED, not skipped', () => {
    expect(kinds('<div aria-label={`${r.name} ')).toEqual(['unparseable-aria-label'])
  })
  it('TRAILING — a real one after a fixed one is still caught', () => {
    const src = [
      "const a = r.name ?? 'SA'",
      'const b = r.site ?? "—"',
      "<div aria-label={`${r.name ?? 'SA'} ok`} />",
      '<div aria-label={`at ${r.site}`} />',
    ].join('\n')
    expect(whats(src)).toEqual(['r.site'])
  })
})

/** The real boundaries, read the way the guard reads them — not restated here,
 *  so a test fixture cannot become the third copy. */
const OWNER_SRC = `export const BAND_RANGE: Record<CritBand, [number, number]> = { minor: [1, 3], moderate: [4, 6], serious: [7, 8], severe: [9, 10] }`
const PAIRS = parseBandRange(OWNER_SRC)
const find = (src: string, path = 'lib/ci-stats/view.ts') => bandRangeFindings(src, path, PAIRS)
const kinds = (src: string, path?: string) => find(src, path).map((v) => v.kind)

describe('parseBandRange', () => {
  it('reads every band out of the owner declaration', () => {
    expect(PAIRS).toEqual([['minor', 1, 3], ['moderate', 4, 6], ['serious', 7, 8], ['severe', 9, 10]])
  })
  it('THROWS rather than returning nothing — an empty reference set would pass every file', () => {
    expect(() => parseBandRange('export const SOMETHING_ELSE = 1')).toThrow()
    expect(() => parseBandRange('export const BAND_RANGE = { minor: [1, 3] }')).toThrow()
  })
})

describe('bandRangeFindings — arm 3a, by name', () => {
  it('CONTROL — sees a literal re-declaration', () => {
    expect(kinds(`const BAND_RANGE: Record<CritBand, [number, number]> = { minor: [1, 3] }`)).toContain('band-range-copy')
  })
  it('HIDDEN — the owner module declaring its own constant is the point', () => {
    expect(find(`export const BAND_RANGE = { minor: [1, 3] }`, 'lib/ci-stats/format.ts')).toEqual([])
  })
  it('HIDDEN — importing it is the fix', () => {
    expect(find(`import { BAND_RANGE } from './format'\nconst x = BAND_RANGE[b]`)).toEqual([])
  })
})

describe('bandRangeFindings — arm 3b, by value', () => {
  // The regression this arm exists for. Byte-for-byte the declaration that was
  // live in components/ci-stats/CiDetailPanel.tsx while arm 3a reported the
  // whole tree clean, because it keys on the identifier and this one is called
  // `rng`. Verified against that file's pre-fix source, not just this fixture.
  it('CONTROL — a full copy under another name is still a copy', () => {
    const src = `const rng: Record<CritBand, [number, number]> = { minor: [1, 3], moderate: [4, 6], serious: [7, 8], severe: [9, 10] }`
    expect(kinds(src, 'components/ci-stats/CiDetailPanel.tsx')).toEqual(['band-range-values-copy'])
  })
  it('CONTROL — a copy missing one band is still worth reporting', () => {
    expect(kinds(`const r = { minor: [1, 3], moderate: [4, 6], serious: [7, 8] }`)).toEqual(['band-range-values-copy'])
  })
  it('CONTROL — order does not matter', () => {
    expect(kinds(`const r = { severe: [9, 10], minor: [1, 3], serious: [7, 8], moderate: [4, 6] }`)).toEqual(['band-range-values-copy'])
  })
  it('HIDDEN — the owner is exempt by path, on both arms', () => {
    expect(find(OWNER_SRC, 'lib/ci-stats/format.ts')).toEqual([])
  })
  it('HIDDEN — one band that happens to match is not a copy', () => {
    expect(find(`const r = { minor: [1, 3], other: [4, 9] }`)).toEqual([])
  })
  it('HIDDEN — the same NAMES with different numbers is a different map', () => {
    expect(find(`const r = { minor: [1, 2], moderate: [3, 6], serious: [7, 9], severe: [10, 10] }`)).toEqual([])
  })
  it('HIDDEN — the label map shares the names but carries no ranges', () => {
    expect(find(`const BAND_LABEL = { minor: 'Minor', moderate: 'Moderate', serious: 'Serious', severe: 'Severe' }`)).toEqual([])
  })
  it('HIDDEN — a commented-out example is not a declaration', () => {
    expect(find(`// const rng = { minor: [1, 3], moderate: [4, 6], serious: [7, 8], severe: [9, 10] }`)).toEqual([])
  })
  it('HIDDEN — presentation-ok with a reason opts out', () => {
    const src = `// presentation-ok: fixture for the guard's own test\nconst rng = { minor: [1, 3], moderate: [4, 6], serious: [7, 8], severe: [9, 10] }`
    expect(find(src)).toEqual([])
  })
  it('a copy that is BOTH named BAND_RANGE and a value match reports once', () => {
    const src = `const BAND_RANGE = { minor: [1, 3], moderate: [4, 6], serious: [7, 8], severe: [9, 10] }`
    expect(find(src).length).toBe(1)
  })
  it('THROWS when the caller forgets the pairs — a silent skip is the failure mode', () => {
    expect(() => bandRangeFindings(`const r = {}`, 'lib/x.ts')).toThrow()
  })
  it('TRAILING — a real one after the fixed one is still caught', () => {
    const src = `import { BAND_RANGE } from './format'\nconst r = { minor: [1, 3], moderate: [4, 6], serious: [7, 8], severe: [9, 10] }`
    expect(kinds(src)).toEqual(['band-range-values-copy'])
  })
})


// ── ARM 5 ───────────────────────────────────────────────────────────────────
//
// Two derivations feed this arm and either can go blind on its own: the FIELD
// NAMES come out of the migration SQL and the SCAN SET out of the imports. An
// empty result from either is indistinguishable from a clean tree, so both are
// pinned here and again in the guard's own run.

/** A miniature of the real ci_stats_now payload — the shapes that matter are a
 *  rounded leaf, an unrounded leaf, a CONTAINER key whose child rounds (the one
 *  that made the first parser return `tiles`, `cases` and `owners` as fields),
 *  and a comment that quotes a rounded pair. */
const RPC_SQL = [
  'create or replace function public.ci_stats_now(p jsonb) returns jsonb as $$',
  "  -- cases -> 'not_a_field', round(o.whatever)   <- a comment, not SQL",
  '  select jsonb_build_object(',
  "    'generated_at', now(),",
  "    'tiles', jsonb_build_object(",
  "      'open', (select count(*) from opn),",
  "      'oldest_days', (select coalesce(round(max(age_d)), 0) from opn),",
  "      'median_age_days', (select round(coalesce(percentile_cont(0.5) within group (order by age_d), 0)::numeric, 1) from opn)),",
  "    'cases', (select jsonb_agg(jsonb_build_object('id', o.id, 'age_days', round(o.age_d), 'past_target', (o.age_d > v_resolve_days))) from opn)",
  '  );',
  '$$ language sql;',
].join('\n')

describe('parseRoundedDisplayFields — arm 5, the field derivation', () => {
  const fields = parseRoundedDisplayFields(RPC_SQL)
  it('CONTROL — reads every rounded leaf, however deeply the round is nested', () => {
    expect(fields).toEqual(['age_days', 'median_age_days', 'oldest_days'])
  })
  it('HIDDEN — a container key is not a field, however much its children round', () => {
    expect(fields).not.toContain('tiles')
    expect(fields).not.toContain('cases')
  })
  it('HIDDEN — an unrounded leaf is not a display value', () => {
    expect(fields).not.toContain('generated_at')
    expect(fields).not.toContain('open')
    expect(fields).not.toContain('past_target')
  })
  it('HIDDEN — a comment that QUOTES a rounded pair contributes nothing', () => {
    // Asking "does this LOOK like SQL" rather than "is this SQL" is the #1084
    // family; the real migration carries exactly such a comment about age_days.
    expect(fields).not.toContain('not_a_field')
  })
  it('returns nothing for SQL that rounds nothing — the runner treats that as fatal', () => {
    expect(parseRoundedDisplayFields("select jsonb_build_object('open', count(*));")).toEqual([])
  })
})

describe('definesCiStatsRpc — which migrations the derivation reads', () => {
  it('CONTROL — a ci_stats definition', () => {
    expect(definesCiStatsRpc(RPC_SQL)).toBe(true)
    expect(definesCiStatsRpc('create or replace function public.ci_stats_base(p jsonb) returns setof record as $$')).toBe(true)
  })
  it('HIDDEN — another function, and a migration that only MENTIONS one', () => {
    expect(definesCiStatsRpc('create or replace function public.uir_stats(p jsonb) returns jsonb as $$')).toBe(false)
    expect(definesCiStatsRpc('-- create or replace function public.ci_stats_now(p jsonb)')).toBe(false)
  })
})

describe('isCiStatsConsumer — the scan set', () => {
  it('CONTROL — the payload modules themselves, by path', () => {
    expect(isCiStatsConsumer('', 'lib/ci-stats/insights.ts')).toBe(true)
    expect(isCiStatsConsumer('', 'components/ci-stats/CaseBoard.tsx')).toBe(true)
  })
  it('CONTROL — a consumer anywhere else, by its import', () => {
    // lib/critical-incidents/ops-digest.ts, the home of Codex finding 9, is in
    // scope this way and is named nowhere.
    expect(isCiStatsConsumer("import type { CiStatsNow } from '@/lib/ci-stats/types'", 'lib/critical-incidents/ops-digest.ts')).toBe(true)
    expect(isCiStatsConsumer("import { fmtInt } from '../ci-stats/format'", 'lib/x/y.ts')).toBe(true)
  })
  it('HIDDEN — an unrelated module, which is what keeps `.days` from meaning this payload', () => {
    expect(isCiStatsConsumer("import { x } from './utils'", 'lib/unmanned/sweep.ts')).toBe(false)
  })
  it('HIDDEN — a comment mentioning the module is not an import', () => {
    expect(isCiStatsConsumer("// see lib/ci-stats/format for the bands", 'lib/x.ts')).toBe(false)
  })
})

describe('roundedThresholdFindings — arm 5', () => {
  const F = ['age_days', 'days', 'days_since', 'median_age_days', 'oldest_days']
  const find = (src: string, path = 'lib/ci-stats/insights.ts') => roundedThresholdFindings(src, F, path)
  const whats = (src: string, path?: string) => find(src, path).map((v) => `${v.what} ${v.op}`)

  // The two shapes this arm exists for, verbatim. Both are checked again against
  // the files' real pre-fix source, not only against these fixtures.
  it('CONTROL — insights.ts L6 before 8396f95f', () => {
    expect(whats('const a = now.cases.filter((c) => c.age_days <= 30)')).toEqual(['c.age_days <='])
  })
  it('CONTROL — ops-digest.ts before Codex finding 9 was closed', () => {
    expect(whats('const past = now.cases.filter((c) => c.age_days > target)')).toEqual(['c.age_days >'])
  })
  it('CONTROL — the operand on the LEFT of the operator', () => {
    // The chain has to be walked back past its receiver for this to be seen at
    // all: the character before the `.` is `o`, not the operator.
    expect(whats('if (7 < o.days_since) flag()')).toEqual(['o.days_since <'])
  })
  it('CONTROL — every comparison operator, and a member chain of any depth', () => {
    expect(whats('const a = r.tiles.oldest_days >= 30')).toEqual(['r.tiles.oldest_days >='])
    expect(whats('const a = x.median_age_days === 14')).toEqual(['x.median_age_days ==='])
    expect(whats('const a = x.age_days !== 0')).toEqual(['x.age_days !=='])
  })
  it('CONTROL — a comparison wrapped onto the next line', () => {
    expect(whats('const a = cases.filter((c) => c.age_days\n  > 30)')).toEqual(['c.age_days >'])
  })
  it('CONTROL — an indexed receiver still resolves to the chain', () => {
    expect(whats('const a = rows[0].age_days > 30')).toEqual(['rows[0].age_days >'])
  })

  it('HIDDEN — sorting subtracts, it does not compare', () => {
    expect(find('rows.sort((a, b) => b.age_days - a.age_days)')).toEqual([])
  })
  it('HIDDEN — Math.max over the display value is fine; only a threshold is not', () => {
    expect(find('const oldest = cases.reduce((m, c) => Math.max(m, c.age_days), 0)')).toEqual([])
  })
  it('HIDDEN — rendering it, which is what a display value is FOR', () => {
    expect(find('<span className={ageTone(c.age_days, resolveDays, c.past_target)}>{c.age_days}{NBSP}d</span>')).toEqual([])
    expect(find('const line = `${c.age_days} d`')).toEqual([])
  })
  it('HIDDEN — a nullability test: rounding cannot turn a number into null', () => {
    // Three live `effort.median_h == null` checks depend on this. Reporting them
    // would be the false-RED half of the family, which is the harder one to spot.
    expect(find('const v = effort.median_age_days == null ? null : effort.median_age_days')).toEqual([])
    expect(find('if (o.days_since === null) return')).toEqual([])
    expect(find('if (null !== o.days_since) go()')).toEqual([])
    expect(find('if (o.days_since !== undefined) go()')).toEqual([])
  })
  it('HIDDEN — an arrow is not a comparison', () => {
    expect(find('const ages = cases.map((c) => c.age_days)')).toEqual([])
  })
  it('HIDDEN — a JSX tag on the next line is not a `<` comparison', () => {
    // The price of letting the operator wrap. Without the JSX guard this reports.
    expect(find('<td>{c.age_days}</td>\n<div />')).toEqual([])
    expect(find('const n = c.age_days\n<Foo />')).toEqual([])
  })
  it('HIDDEN — a longer field name is not matched by a shorter one that shares its start', () => {
    // `days` sorts before `days_since` in the derived set, so the alternation
    // reaches it first; the word boundary is what sends it back.
    expect(whats('if (o.days_since > 7) flag()')).toEqual(['o.days_since >'])
  })
  it('HIDDEN — a field that is not rounded', () => {
    expect(find('if (c.criticality > 8) flag()')).toEqual([])
    expect(find('if (t.past_target) flag()')).toEqual([])
  })
  it('HIDDEN — a commented-out comparison is not a comparison', () => {
    expect(find('// if (c.age_days > 30) flag()')).toEqual([])
  })
  it('HIDDEN — presentation-ok with a reason opts out', () => {
    expect(find('// presentation-ok: whole days is the unit this column is stored in\nif (c.age_days > 30) flag()')).toEqual([])
  })
  it('HIDDEN — a file outside the scan set, which is what makes `.days` safe', () => {
    expect(find('if (row.days > 7) flag()', 'lib/unmanned/sweep.ts')).toEqual([])
    // …and the same line inside it is reported, so the scoping is doing the work
    // rather than the matcher quietly failing.
    expect(whats('if (row.days > 7) flag()')).toEqual(['row.days >'])
  })

  it('THROWS when the caller forgets the field set — a silent skip is the failure mode', () => {
    expect(() => roundedThresholdFindings('if (c.age_days > 30) f()', null, 'lib/ci-stats/x.ts')).toThrow()
    expect(() => roundedThresholdFindings('if (c.age_days > 30) f()', [], 'lib/ci-stats/x.ts')).toThrow()
  })
  it('KNOWN_ROUNDED_FIELDS is what the runner refuses to start without', () => {
    expect(KNOWN_ROUNDED_FIELDS.length).toBeGreaterThan(0)
    expect(KNOWN_ROUNDED_FIELDS).toContain('age_days')
  })
  it('TRAILING — a real one after an opted-out one is still caught', () => {
    const src = ['// presentation-ok: display only, no threshold here', 'const a = c.age_days > 1', 'const b = c.age_days > 30'].join('\n')
    expect(whats(src)).toEqual(['c.age_days >'])
    expect(find(src)[0].line).toBe(3)
  })
})
