// Unit test for the cron-registry guard's parsers
// (`scripts/lib/cron-registry-matchers.mjs`, used by `npm run lint:crons`).
//
// **Why this file exists: every parser here is a grep-grade regex/scan over TS
// source, and a parser that silently matches nothing (or matches the wrong
// span) prints the same "OK" line as a guard that read the file correctly.**
// When that happens a scheduled cron job runs unmonitored and nobody finds
// out. Three traps found while writing these assertions were SILENT and have
// since been FIXED in `cron-registry-matchers.mjs` (brace/bracket-matching
// instead of a naive regex) — the tests below now assert the CORRECT
// behaviour, with a comment naming what the defect used to be:
//
//   1. `LITERAL_HEAD_RE` used to require the hand-written literal's closing
//      `}` at column 0 — an indented close made the entry vanish entirely,
//      no problem reported. Fixed: brace-matched forward from the opening
//      `{`, so indentation is irrelevant.
//   2. The `MONITORED_CRONS` array capture used to stop at the first literal
//      `]` anywhere in the body (including inside a `//` comment), silently
//      dropping every entry past that point. Fixed: bracket-matched forward
//      from the opening `[`.
//   3. The membership set used to strip `//` comments but not `/* */` —
//      a block comment sharing a line with a member corrupted that entry.
//      Fixed: `stripArrayComments` strips both.
//   4. `parseCronCalls`'s body capture used to be LAZY up to the first `}`
//      immediately followed by `)`, which truncated on a nested
//      function-call value (`buildHref({foo:1})`) while parsing a plain
//      nested object field fine either way. Fixed the same way: brace-match
//      forward from the opening `{`, so both shapes now parse correctly
//      regardless of field order.
//
// One trap was left alone because it already fails LOUD, not silently:
// `KEY_RE`/`SCHEDULE_RE` only accept single-quoted strings — a double-quoted
// or backtick key/schedule fails to parse and surfaces an explicit "could
// not parse key/schedule" problem. Same for `VERCEL_CRON_PATH_RE` rejecting
// a trailing slash / nested path. Nothing to fix there.
//
// So, as in tap-target-matchers.test.ts, the assertions below are still
// mostly NEGATIVE-shaped (what must NOT silently vanish, what must still
// parse despite an indentation/comment/nesting shape that used to defeat
// it) — a happy-path test alone would have passed against all of the above.

import { describe, it, expect } from 'vitest'
import {
  buildCallHeadRe,
  resolveDefiners,
  findUnrecognisedCronConsts,
  LITERAL_HEAD_RE,
  MONITORED_ARRAY_HEAD_RE,
  KEY_RE,
  SCHEDULE_RE,
  VERCEL_CRON_PATH_RE,
  matchingBrace,
  matchingBracket,
  stripArrayComments,
  parseCronCalls,
  parseHandWrittenLiterals,
  parseMonitoredMembership,
  matchVercelCronPath,
  analyzeRegistry,
  analyzeVercelCrons,
  crossCheck,
  VERCEL_EXEMPT,
} from '../lib/cron-registry-matchers.mjs'

describe('matchingBrace / matchingBracket', () => {
  it('finds the balanced close, skipping nested pairs', () => {
    const src = '{ a: { b: 1 }, c: 2 }REST'
    expect(matchingBrace(src, 0)).toBe(src.indexOf('}REST'))
    const arr = '[ 1, [2, 3], 4 ]REST'
    expect(matchingBracket(arr, 0)).toBe(arr.indexOf(']REST'))
  })

  it('is quote-aware — a brace/bracket inside a string does not affect depth', () => {
    const src = `{ href: '/x}y' }REST`
    expect(matchingBrace(src, 0)).toBe(src.indexOf('}REST'))
    const arr = `[ '/x]y', 2 ]REST`
    expect(matchingBracket(arr, 0)).toBe(arr.indexOf(']REST'))
  })

  it('returns -1 when unbalanced', () => {
    expect(matchingBrace('{ a: 1', 0)).toBe(-1)
    expect(matchingBracket('[ 1, 2', 0)).toBe(-1)
  })
})

describe('stripArrayComments', () => {
  it('strips both // and /* */ forms', () => {
    const out = stripArrayComments('foo, // line\n bar, /* block */ baz,')
    expect(out).not.toContain('line')
    expect(out).not.toContain('block')
    expect(out).toContain('foo')
    expect(out).toContain('bar')
    expect(out).toContain('baz')
  })
})

describe('parseCronCalls', () => {
  it('parses a normal defineHeartbeatCron / definePgCron call', () => {
    const src = `
export const foo = defineHeartbeatCron({
  key: 'foo',
  label: 'Foo',
  schedule: '0 * * * *',
})
export const bar = definePgCron({
  key: 'bar',
  label: 'Bar',
  schedule: '*/5 * * * *',
})
`
    const { entries, problems } = parseCronCalls(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([
      { constName: 'foo', mode: 'heartbeat', key: 'foo', schedule: '0 * * * *' },
      { constName: 'bar', mode: 'pg_cron', key: 'bar', schedule: '*/5 * * * *' },
    ])
  })

  it('fails loud (left as-is): a double-quoted or backtick key/schedule is NOT parsed', () => {
    // KEY_RE / SCHEDULE_RE only accept single quotes — a silent miss that
    // surfaces as an explicit "could not parse" problem, not silence. This
    // trap was deliberately left alone (see the header docblock).
    const src = `export const foo = defineHeartbeatCron({ key: "foo", schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual(['registry.ts: could not parse key/schedule for const foo'])
  })

  it('a backtick key is also not parsed', () => {
    const src = 'export const foo = defineHeartbeatCron({ key: `foo`, schedule: \'0 * * * *\' })'
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems.length).toBe(1)
  })

  it('a plain nested config object parses correctly regardless of field order', () => {
    const before = `export const x = defineHeartbeatCron({ key: 'x', schedule: '0 * * * *', audience: { admins: true } })`
    const after = `export const x = defineHeartbeatCron({ audience: { admins: true }, key: 'x', schedule: '0 * * * *' })`
    for (const src of [before, after]) {
      const { entries, problems } = parseCronCalls(src)
      expect(problems).toEqual([])
      expect(entries).toEqual([{ constName: 'x', mode: 'heartbeat', key: 'x', schedule: '0 * * * *' }])
    }
  })

  it('a multi-line entry parses fully', () => {
    const src = `export const x = defineHeartbeatCron({
  key: 'x',
  label: 'X',
  schedule: '0 * * * *',
  defaultStaleHours: 4,
})`
    const { entries, problems } = parseCronCalls(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([{ constName: 'x', mode: 'heartbeat', key: 'x', schedule: '0 * * * *' }])
  })

  it('FIXED: a nested function-call value no longer truncates the body, regardless of field order', () => {
    // Defect this used to be: `buildHref({foo:1})`'s inner `}` sits directly
    // against a `)`, so the OLD lazy-regex capture (`\{([\s\S]*?)\}\)`)
    // stopped there instead of at the outer call's own close. With
    // key/schedule BEFORE the truncation point they still parsed — looking
    // fully parsed while the trailing config silently vanished; with
    // key/schedule AFTER, they were lost outright. Brace-matching forward
    // from the opening `{` fixes both shapes: the scanner tracks `{`/`}`
    // depth for real, so a `}` that closes an inner call no longer looks
    // like the outer object's own end.
    const keyFirst = `export const x = defineHeartbeatCron({ key: 'x', schedule: '0 * * * *', degradedDrillHref: buildHref({foo:1}) })`
    const keyAfter = `export const x = defineHeartbeatCron({ degradedDrillHref: buildHref({foo:1}), key: 'x', schedule: '0 * * * *' })`
    for (const src of [keyFirst, keyAfter]) {
      const { entries, problems } = parseCronCalls(src)
      expect(problems).toEqual([])
      expect(entries).toEqual([{ constName: 'x', mode: 'heartbeat', key: 'x', schedule: '0 * * * *' }])
    }
  })

  it('reports a problem (does not silently vanish) when the braces are genuinely unbalanced', () => {
    const src = `export const x = defineHeartbeatCron({ key: 'x', schedule: '0 * * * *' )`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual(['registry.ts: could not find a balanced {...}) for const x — unbalanced braces'])
  })
})

describe('parseHandWrittenLiterals', () => {
  it('parses a hand-written literal whose closing brace is at column 0', () => {
    const src = `export const ddoAutomation: HeartbeatCron = {
  key: 'ddo-automation',
  label: 'DDO automation',
  schedule: '0 */6 * * *',
}
`
    const { entries, problems } = parseHandWrittenLiterals(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([{ constName: 'ddoAutomation', mode: 'heartbeat', key: 'ddo-automation', schedule: '0 */6 * * *' }])
  })

  it('FIXED: an INDENTED closing brace now parses correctly (used to make the entry vanish silently)', () => {
    // Defect this used to be: `LITERAL_RE` required the closing `}` at
    // column 0 (`\n\}`, not `\n\s*\}`). An indented close made the entry
    // disappear ENTIRELY — no problem reported, just silently absent from
    // `entries`. Fixed: brace-matched forward from the opening `{`, so the
    // closing brace's indentation (or lack of a trailing newline before it)
    // no longer matters.
    const src = `export const ddoAutomation: HeartbeatCron = {
  key: 'ddo-automation',
  label: 'DDO automation',
  schedule: '0 */6 * * *',
  }
`
    const { entries, problems } = parseHandWrittenLiterals(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([{ constName: 'ddoAutomation', mode: 'heartbeat', key: 'ddo-automation', schedule: '0 */6 * * *' }])
  })

  it('reports a problem (does not silently vanish) when the braces are genuinely unbalanced', () => {
    const src = `export const ddoAutomation: HeartbeatCron = {\n  key: 'x',\n  schedule: '0 * * * *',\n`
    const { entries, problems } = parseHandWrittenLiterals(src)
    expect(entries).toEqual([])
    expect(problems).toEqual([
      'registry.ts: could not find a balanced {...} for hand-written const ddoAutomation — unbalanced braces',
    ])
  })
})

describe('parseMonitoredMembership', () => {
  it('parses a normal array', () => {
    const src = `export const MONITORED_CRONS: MonitoredCron[] = [
  foo,
  bar,
]`
    const { listed, problems } = parseMonitoredMembership(src)
    expect(problems).toEqual([])
    expect(listed).toEqual(new Set(['foo', 'bar']))
  })

  it('FIXED: a stray `]` inside a comment no longer truncates the list', () => {
    // Defect this used to be: the array capture stopped at the first
    // literal `]` anywhere in the body, including inside a `//` comment
    // (e.g. one mentioning a TS array type) — everything after was silently
    // dropped, and a real entry past the cut was wrongly reported as
    // "defined but NOT in MONITORED_CRONS". Fixed: bracket-matched forward
    // from the opening `[`, so a `]` inside a comment no longer looks like
    // the array's own close.
    const src = `export const MONITORED_CRONS: MonitoredCron[] = [
  foo,
  bar, // tags: string[]
  baz,
]`
    const { listed, problems } = parseMonitoredMembership(src)
    expect(problems).toEqual([])
    expect(listed).toEqual(new Set(['foo', 'bar', 'baz']))
  })

  it('FIXED: a /* */ block comment no longer corrupts the neighbouring entry', () => {
    // Defect this used to be: the membership set stripped `//` line
    // comments but not `/* */` block comments, so a block comment sharing a
    // line with an identifier corrupted that set entry
    // (`'/* deprecated */\n  baz'` instead of `'baz'`), and the real member
    // was then wrongly reported as missing. Fixed: `stripArrayComments`
    // strips both forms before splitting on commas.
    const src = `export const MONITORED_CRONS: MonitoredCron[] = [
  foo,
  bar, /* deprecated */
  baz,
]`
    const { listed, problems } = parseMonitoredMembership(src)
    expect(problems).toEqual([])
    expect(listed).toEqual(new Set(['foo', 'bar', 'baz']))
  })

  it('reports a problem (not a silent empty Set) when the array cannot be found at all', () => {
    const src = 'export const SOMETHING_ELSE = 1'
    const { listed, problems } = parseMonitoredMembership(src)
    expect(listed).toBeNull()
    expect(problems).toEqual(['registry.ts: could not find the MONITORED_CRONS array'])
  })

  it('reports a problem (not a silent empty Set) when the brackets are unbalanced', () => {
    const src = 'export const MONITORED_CRONS: MonitoredCron[] = [\n  foo,\n  bar,\n'
    const { listed, problems } = parseMonitoredMembership(src)
    expect(listed).toBeNull()
    expect(problems).toEqual(['registry.ts: MONITORED_CRONS array is not closed — unbalanced brackets'])
  })
})

describe('KEY_RE / SCHEDULE_RE — single-quote only', () => {
  it('rejects double-quoted and backtick strings', () => {
    expect(KEY_RE.exec('key: "foo"')).toBeNull()
    expect(KEY_RE.exec('key: `foo`')).toBeNull()
    expect(SCHEDULE_RE.exec('schedule: "0 * * * *"')).toBeNull()
  })

  it('accepts single-quoted strings', () => {
    expect(KEY_RE.exec("key: 'foo'")?.[1]).toBe('foo')
    expect(SCHEDULE_RE.exec("schedule: '0 * * * *'")?.[1]).toBe('0 * * * *')
  })
})

describe('matchVercelCronPath', () => {
  it('accepts a bare /api/cron/<key>', () => {
    expect(matchVercelCronPath('/api/cron/foo')).toBe('foo')
  })

  it('rejects a trailing slash', () => {
    expect(matchVercelCronPath('/api/cron/foo/')).toBeNull()
  })

  it('rejects a nested path', () => {
    expect(matchVercelCronPath('/api/cron/foo/bar')).toBeNull()
  })

  it('rejects a path with the wrong prefix', () => {
    expect(matchVercelCronPath('/api/other/foo')).toBeNull()
  })
})

describe('analyzeRegistry — the positive control', () => {
  it('reports the guard-regexes-broken problem when parsing finds ZERO entries', () => {
    // This is the one thing standing between this guard and total silence:
    // if a future rewrite of registry.ts changes shape enough that every
    // parser stops matching, entries.length === 0 must be loud.
    const src = 'export const NOTHING_MATCHES_HERE = 1'
    const { entries, problems } = analyzeRegistry(src)
    expect(entries).toEqual([])
    expect(problems).toContain('registry.ts: parsed ZERO cron entries — the guard regexes no longer match; fix the guard')
  })

  it('flags a defined const that is missing from MONITORED_CRONS', () => {
    const src = `
export const foo = defineHeartbeatCron({ key: 'foo', schedule: '0 * * * *' })
export const MONITORED_CRONS: MonitoredCron[] = [
]`
    const { problems } = analyzeRegistry(src)
    expect(problems).toContain(`registry.ts: const foo ('foo') is defined but NOT in MONITORED_CRONS — it is silently unmonitored`)
  })

  it('does not flag a const that IS listed', () => {
    const src = `
export const foo = defineHeartbeatCron({ key: 'foo', schedule: '0 * * * *' })
export const MONITORED_CRONS: MonitoredCron[] = [
  foo,
]`
    const { problems } = analyzeRegistry(src)
    expect(problems).toEqual([])
  })
})

describe('analyzeVercelCrons', () => {
  it('builds the key->schedule map from a normal vercel.json', () => {
    const { vercelByKey, problems } = analyzeVercelCrons({
      crons: [{ path: '/api/cron/foo', schedule: '0 * * * *' }],
    })
    expect(problems).toEqual([])
    expect(vercelByKey.get('foo')).toBe('0 * * * *')
  })

  it('flags a cron path that does not match /api/cron/<key>', () => {
    const { vercelByKey, problems } = analyzeVercelCrons({
      crons: [{ path: '/api/other/foo', schedule: '0 * * * *' }],
    })
    expect(vercelByKey.size).toBe(0)
    expect(problems).toEqual(['vercel.json: cron path "/api/other/foo" does not match /api/cron/<key>'])
  })

  it('flags a duplicate cron path', () => {
    const { problems } = analyzeVercelCrons({
      crons: [
        { path: '/api/cron/foo', schedule: '0 * * * *' },
        { path: '/api/cron/foo', schedule: '5 * * * *' },
      ],
    })
    expect(problems).toEqual(['vercel.json: duplicate cron path "/api/cron/foo"'])
  })
})

describe('crossCheck', () => {
  const routeExists = (existing: Set<string>) => (key: string) => existing.has(key)

  it('flags a heartbeat entry with no vercel.json schedule', () => {
    const entries = [{ constName: 'foo', mode: 'heartbeat' as const, key: 'foo', schedule: '0 * * * *' }]
    const problems = crossCheck(entries, new Map(), routeExists(new Set(['foo'])))
    expect(problems).toContain(
      `registry 'foo': heartbeat cron has NO vercel.json entry — it will never run and will go 'missing' after the grace window`,
    )
  })

  it('flags a schedule mismatch', () => {
    const entries = [{ constName: 'foo', mode: 'heartbeat' as const, key: 'foo', schedule: '0 * * * *' }]
    const vercelByKey = new Map([['foo', '5 * * * *']])
    const problems = crossCheck(entries, vercelByKey, routeExists(new Set(['foo'])))
    expect(problems).toContain(`'foo': schedule mismatch — registry '0 * * * *' vs vercel.json '5 * * * *' (they must be identical)`)
  })

  it('flags a missing route file', () => {
    const entries = [{ constName: 'foo', mode: 'heartbeat' as const, key: 'foo', schedule: '0 * * * *' }]
    const vercelByKey = new Map([['foo', '0 * * * *']])
    const problems = crossCheck(entries, vercelByKey, routeExists(new Set()))
    expect(problems).toContain(`'foo': route file app/api/cron/foo/route.ts does not exist`)
  })

  it('does not flag a clean matching heartbeat entry', () => {
    const entries = [{ constName: 'foo', mode: 'heartbeat' as const, key: 'foo', schedule: '0 * * * *' }]
    const vercelByKey = new Map([['foo', '0 * * * *']])
    const problems = crossCheck(entries, vercelByKey, routeExists(new Set(['foo'])))
    expect(problems).toEqual([])
  })

  it('pg_cron entries are exempt from the vercel.json cross-check', () => {
    const entries = [{ constName: 'foo', mode: 'pg_cron' as const, key: 'foo', schedule: '0 * * * *' }]
    const problems = crossCheck(entries, new Map(), routeExists(new Set()))
    expect(problems).toEqual([])
  })

  it('flags a vercel.json cron with no heartbeat entry', () => {
    const vercelByKey = new Map([['orphan', '0 * * * *']])
    const problems = crossCheck([], vercelByKey, routeExists(new Set()))
    expect(problems).toContain(
      `vercel.json '/api/cron/orphan': scheduled cron has NO MONITORED_CRONS heartbeat entry — it runs unmonitored. Add a defineHeartbeatCron entry (lib/cron-health/registry.ts) and wrap the route with withCronHealth.`,
    )
  })

  it('does NOT flag the VERCEL_EXEMPT watchdog route even with no heartbeat entry', () => {
    expect(VERCEL_EXEMPT.has('cron-health')).toBe(true)
    const vercelByKey = new Map([['cron-health', '0 * * * *']])
    const problems = crossCheck([], vercelByKey, routeExists(new Set()))
    expect(problems).toEqual([])
  })
})

describe('regex source sanity (documents the shapes above operate on)', () => {
  it('buildCallHeadRe / LITERAL_HEAD_RE / MONITORED_ARRAY_HEAD_RE are the exact patterns this test pins', () => {
    // If any of these ever change, the tests above are testing stale
    // behaviour — this is a tripwire, not a real assertion about semantics.
    expect(buildCallHeadRe(['defineHeartbeatCron', 'definePgCron']).source).toContain('defineHeartbeatCron|definePgCron')
    expect(LITERAL_HEAD_RE.source).toContain('HeartbeatCron|PgCronCron|MonitoredCron')
    expect(MONITORED_ARRAY_HEAD_RE.source).toContain('MONITORED_CRONS')
    expect(VERCEL_CRON_PATH_RE.source).toBe('^\\/api\\/cron\\/([^/]+)$')
  })
})

// ---------------------------------------------------------------------------
// Fail-open shapes: a cron declared through a same-file alias/wrapper or an
// annotated literal other than `: HeartbeatCron` used to be dropped from the
// parse, so the "is it in MONITORED_CRONS" check never saw it and lint:crons
// printed OK for an unmonitored job.
// ---------------------------------------------------------------------------
describe('same-file aliases and wrappers of the definers', () => {
  const cfg = (k: string) => `{ key: '${k}', label: 'L', schedule: '0 * * * *' }`

  it('an alias of definePgCron is parsed, so an unlisted alias-declared cron is flagged', () => {
    // Catches: `const def = definePgCron; export const x = def({...})` vanishing
    // from entries, leaving x silently out of MONITORED_CRONS with a green guard.
    const src = `
const def = definePgCron
export const x = def(${cfg('x')})
export const MONITORED_CRONS: MonitoredCron[] = [
]`
    const { problems } = analyzeRegistry(src)
    expect(problems).toContain(`registry.ts: const x ('x') is defined but NOT in MONITORED_CRONS — it is silently unmonitored`)
    expect(parseCronCalls(src).entries).toEqual([{ constName: 'x', mode: 'pg_cron', key: 'x', schedule: '0 * * * *' }])
  })

  it('aliases of aliases resolve to a fixpoint (order independent)', () => {
    const src = `
const second = first
const first = defineHeartbeatCron
export const y = second(${cfg('y')})`
    expect(resolveDefiners(src).get('second')).toBe('heartbeat')
    expect(parseCronCalls(src).entries.map((e) => e.constName)).toEqual(['y'])
  })

  it('a function wrapper that returns definePgCron(...) is a definer', () => {
    // Catches: a wrapper-declared cron being dropped from entries (green guard,
    // unmonitored job). The schedule lives in the wrapper body, the key in the call.
    const src = `
function mk(cfg: { key: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '0 * * * *' })
}
export const z = mk({ key: 'z' })`
    const { entries, problems } = parseCronCalls(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([{ constName: 'z', mode: 'pg_cron', key: 'z', schedule: '0 * * * *' }])
  })

  it('a wrapper that overrides the caller\'s schedule or key is reported, not passed', () => {
    // Catches: the wrapper body being read after the caller's with first-match-wins,
    // so the registry records the caller's schedule while the wrapper really runs another.
    const src = `
function mk(cfg: { key: string; schedule: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '5 * * * *' })
}
export const z = mk({ key: 'z', schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual([`registry.ts: key/schedule of const z differ between the call and wrapper mk — ambiguous`])
  })

  it('an alias of a wrapper that overrides the schedule is reported too', () => {
    // Catches: the conflict check reading only the alias's one-line span, so the
    // wrapper's own schedule behind `const alias = mk` is never compared.
    const src = `
function mk(cfg: { key: string; schedule: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '5 * * * *' })
}
const alias = mk
export const z = alias({ key: 'z', schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual([`registry.ts: key/schedule of const z differ between the call and wrapper alias — ambiguous`])
  })

  it('a wrapper name inside a string or comment of another wrapper does not join its chain', () => {
    // Catches: the chain walk following every known definer name found ANYWHERE in a span, so
    // `hourly`'s 'daily' label and comment dragged in daily()'s schedule and a false "ambiguous".
    const src = `
function daily(cfg: { key: string }) {
  return definePgCron({ ...cfg, schedule: '0 0 * * *' })
}
function hourly(cfg: { key: string }) {
  return definePgCron({ ...cfg, label: 'daily' /* not daily() */ })
}
export const x = hourly({ key: 'x', schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([{ constName: 'x', mode: 'pg_cron', key: 'x', schedule: '0 * * * *' }])
  })

  it('a wrapper that really calls another wrapper with a different schedule is still ambiguous', () => {
    // Catches: the string/comment blanking also hiding genuine code calls in the chain.
    const src = `
function inner(cfg: { key: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '5 * * * *' })
}
function outer(cfg: { key: string }) {
  return inner({ ...cfg }) // outer wraps inner
}
export const z = outer({ key: 'z', schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual([`registry.ts: key/schedule of const z differ between the call and wrapper outer — ambiguous`])
  })

  it('a wrapper reached through .call or as a value is still in the chain (ambiguous)', () => {
    // Catches: the chain walk following only `name(` / `= name`, so `daily.call(...)` dropped daily's schedule.
    const src = `
function daily(cfg: { key: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '5 * * * *' })
}
function outer(cfg: { key: string }) {
  return cfg.daily ? daily.call(null, cfg) : definePgCron(cfg)
}
export const z = outer({ key: 'z', schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual([`registry.ts: key/schedule of const z differ between the call and wrapper outer — ambiguous`])
  })

  it('a regex literal holding a quote does not hide the wrapper\'s definePgCron call', () => {
    // Catches: the quote state desyncing on /'/ and blanking the real call, so mk stopped being a definer and
    // `nightly` silently dropped out of the guard.
    const src = `
function mk(cfg: { key: string }) {
  const slug = cfg.key.replace(/'/g, '')
  return definePgCron({ ...cfg, jobName: slug, schedule: '0 0 * * *' })
}
export const nightly = mk({ key: 'nightly' })`
    const { entries, problems } = parseCronCalls(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([{ constName: 'nightly', mode: 'pg_cron', key: 'nightly', schedule: '0 0 * * *' }])
  })

  it('a wrapper reached through a spread call is still in the chain (ambiguous)', () => {
    // Catches: the property-access lookbehind also rejecting `...daily(cfg)`, so daily's schedule was dropped.
    const src = `
function daily(cfg: { key: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '5 * * * *' })
}
function outer(cfg: { key: string }) {
  return { ...daily(cfg), ok: definePgCron(cfg) }
}
export const z = outer({ key: 'z', schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual([`registry.ts: key/schedule of const z differ between the call and wrapper outer — ambiguous`])
  })

  it('a backtick inside a regex literal does not hide the wrapper\'s definePgCron call', () => {
    // Catches: the backtick in /[`]/ opening a template that blanked the real call, so mk stopped being a definer
    // and `nightly` silently dropped out of the guard.
    const src = [
      'function mk(cfg: { key: string }) {',
      "  const slug = cfg.key.replace(/[`]/g, '')",
      "  return definePgCron({ ...cfg, jobName: slug, schedule: '0 0 * * *' })",
      '}',
      "export const nightly = mk({ key: 'nightly' })",
    ].join('\n')
    const { entries, problems } = parseCronCalls(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([{ constName: 'nightly', mode: 'pg_cron', key: 'nightly', schedule: '0 0 * * *' }])
  })

  it('a wrapper that sets schedule or key to a non-literal while the caller supplies it is reported (#132)', () => {
    // Catches: parseKeySchedule reading only single-quoted literals, so `schedule: HOURLY` in the wrapper was
    // invisible, the caller's literal schedule was recorded and the real registry ran HOURLY.
    const schedule = `
const HOURLY = '5 * * * *'
function mk(cfg: Input) {
  return defineHeartbeatCron({ ...cfg, schedule: HOURLY })
}
export const job = mk({ key: 'job', schedule: '0 * * * *' })`
    const a = parseCronCalls(schedule)
    expect(a.entries).toEqual([])
    expect(a.problems).toEqual([`registry.ts: key/schedule of const job differ between the call and wrapper mk — ambiguous`])
    const key = `
const NAME = 'other'
function mk(cfg: Input) {
  return defineHeartbeatCron({ ...cfg, key: NAME })
}
export const job = mk({ key: 'job', schedule: '0 * * * *' })`
    expect(parseCronCalls(key).problems).toEqual([`registry.ts: key/schedule of const job differ between the call and wrapper mk — ambiguous`])
  })

  it('a non-literal override in a nested wrapper of the chain is reported too (#132)', () => {
    const src = `
function inner(cfg: Input) {
  return definePgCron({ ...cfg, schedule: pickSchedule(cfg) })
}
function outer(cfg: Input) {
  return inner({ ...cfg, label: 'L' })
}
export const job = outer({ key: 'job', schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual([`registry.ts: key/schedule of const job differ between the call and wrapper outer — ambiguous`])
  })

  it('a wrapper that only forwards the caller\'s own schedule/key is not an override (#132 positive control)', () => {
    const fn = `
function mk(cfg: Input) {
  return defineHeartbeatCron({ ...cfg, key: cfg.key, schedule: cfg.schedule, label: 'L' })
}
export const job = mk({ key: 'job', schedule: '0 * * * *' })`
    expect(parseCronCalls(fn).problems).toEqual([])
    expect(parseCronCalls(fn).entries).toEqual([{ constName: 'job', mode: 'heartbeat', key: 'job', schedule: '0 * * * *' }])
    const arrow = `
const mk = (cfg: { key: string; schedule: string }) => definePgCron({
  schedule: cfg.schedule,
  key: cfg.key,
})
export const job = mk({ key: 'job', schedule: '0 * * * *' })`
    expect(parseCronCalls(arrow).problems).toEqual([])
    expect(parseCronCalls(arrow).entries).toEqual([{ constName: 'job', mode: 'pg_cron', key: 'job', schedule: '0 * * * *' }])
    // A forwarder that goes on to compute something else is an override, not a forward.
    const computed = fn.replace('schedule: cfg.schedule', 'schedule: cfg.schedule ?? HOURLY')
    expect(parseCronCalls(computed).problems).toEqual([`registry.ts: key/schedule of const job differ between the call and wrapper mk — ambiguous`])
  })

  it('a regex literal ending in // does not hide the wrapper\'s daily() call (#153)', () => {
    // Catches: the trailing `\//` of /https?:\/\// starting a fake line comment that blanked `daily(cfg)`, so
    // daily's different schedule left the chain and the caller's schedule was accepted unflagged.
    const src = `
function daily(cfg: { key: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '5 * * * *' })
}
function outer(cfg: { key: string }) {
  return /https?:\\/\\//.test(cfg.key) ? daily(cfg) : definePgCron(cfg)
}
export const z = outer({ key: 'z', schedule: '0 * * * *' })`
    const { entries, problems } = parseCronCalls(src)
    expect(entries).toEqual([])
    expect(problems).toEqual([`registry.ts: key/schedule of const z differ between the call and wrapper outer — ambiguous`])
  })

  it('division and a URL inside a string are still not read as a regex or comment (#153)', () => {
    // Catches: the regex recogniser treating `/` after an identifier as a regex start and blanking real code.
    const src = `
function daily(cfg: { key: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '5 * * * *' })
}
function outer(cfg: { key: string }) {
  const half = cfg.total / 2 / 3, url = 'http://example.test/x'
  return half > 0 ? daily(cfg) : definePgCron(cfg)
}
export const z = outer({ key: 'z', schedule: '0 * * * *' })`
    expect(parseCronCalls(src).problems).toEqual([`registry.ts: key/schedule of const z differ between the call and wrapper outer — ambiguous`])
    const quiet = `
function outer(cfg: { key: string }) {
  const half = cfg.total / 2 / 3, url = 'http://example.test/x'
  return /a[/]b\\//.test(url) ? definePgCron({ ...cfg, schedule: '0 * * * *' }) : half
}
export const z = outer({ key: 'z' })`
    expect(parseCronCalls(quiet).problems).toEqual([])
    expect(parseCronCalls(quiet).entries).toEqual([{ constName: 'z', mode: 'pg_cron', key: 'z', schedule: '0 * * * *' }])
  })

  it('a quoted property name still counts as the wrapper setting the field (R1-B1)', () => {
    // Catches: the blanker emptying `'schedule'`, so the override check never saw `'schedule': HOURLY`.
    const amb = `registry.ts: key/schedule of const job differ between the call and wrapper mk — ambiguous`
    const sched = `
const HOURLY = '5 * * * *'
function mk(cfg: Input) {
  return definePgCron({ ...cfg, 'schedule': HOURLY })
}
export const job = mk({ key: 'job', schedule: '0 * * * *' })`
    expect(parseCronCalls(sched).problems).toEqual([amb])
    const key = `
function mk(cfg: Input) {
  return definePgCron({ ...cfg, "key": NAME })
}
export const job = mk({ key: 'job', schedule: '0 * * * *' })`
    expect(parseCronCalls(key).problems).toEqual([amb])
  })

  it('a quoted property name with a literal value is reported, since the literal compare cannot read it (R2-B1)', () => {
    // Catches: `'schedule': '5 * * * *'` skipped as a plain literal while SCHEDULE_RE only reads unquoted names,
    // so the caller's different schedule was recorded unflagged.
    const src = `
function mk(cfg: Input) {
  return definePgCron({ ...cfg, 'schedule': '5 * * * *' })
}
export const job = mk({ key: 'job', schedule: '0 * * * *' })`
    expect(parseCronCalls(src).problems).toEqual([`registry.ts: key/schedule of const job differ between the call and wrapper mk — ambiguous`])
  })

  it('a value that only starts with a literal is not a plain literal (R1-B2)', () => {
    // Catches: `startsWith("'")` exempting `'0 * * * *'.replace(...)`, whose real value differs from the caller's.
    for (const value of [`'0 * * * *'.replace('0', '5')`, `'0 * * * *' + suffix`]) {
      const src = `
function mk(cfg: Input) {
  return definePgCron({ ...cfg, schedule: ${value} })
}
export const job = mk({ key: 'job', schedule: '0 * * * *' })`
      expect(parseCronCalls(src).problems).toEqual([`registry.ts: key/schedule of const job differ between the call and wrapper mk — ambiguous`])
    }
  })

  it('an intermediate wrapper\'s literal counts as supplying the field to an inner non-literal override (R1-B3)', () => {
    // Catches: only the outermost call counting as the supplier, so outer's literal schedule was overridden by inner unreported.
    const src = `
function inner(cfg: Input) {
  return definePgCron({ ...cfg, schedule: pickSchedule(cfg) })
}
function outer(cfg: Input) {
  return inner({ ...cfg, schedule: '0 * * * *' })
}
export const job = outer({ key: 'job' })`
    expect(parseCronCalls(src).problems).toEqual([`registry.ts: key/schedule of const job differ between the call and wrapper outer — ambiguous`])
  })

  it('a TypeScript postfix non-null before a division does not open a regex (R1-B4)', () => {
    // Catches: `!` read as a regex preceder, so `cfg.n! / 2 ... //` blanked the daily() call between the slashes.
    const src = `
function daily(cfg: { key: string }) {
  return definePgCron({ ...cfg, label: 'L', schedule: '5 * * * *' })
}
function outer(cfg: { key: string; n?: number }) {
  return cfg.n! / 2 > 1 ? daily(cfg) : definePgCron(cfg) // half
}
export const z = outer({ key: 'z', schedule: '0 * * * *' })`
    expect(parseCronCalls(src).problems).toEqual([`registry.ts: key/schedule of const z differ between the call and wrapper outer — ambiguous`])
  })

  // #161: the eight edge cases from #156's review rounds, re-tested against #158's override detection.
  describe('wrapper override edge cases (#161)', () => {
    const amb = `registry.ts: key/schedule of const job differ between the call and wrapper mk — ambiguous`
    const call = `export const job = mk({ key: 'job', schedule: '0 * * * *' })`
    const withConfig = (config: string, params = 'cfg: Input') =>
      `const HOURLY = '5 * * * *'\nfunction mk(${params}) {\n  return definePgCron(${config})\n}\n${call}`
    const reported = [
      // Catches: a spread of something that is not the config parameter, AFTER an override, being read as
      // handing the caller's schedule back, so the caller's literal was recorded while the wrapper ran HOURLY.
      ['1: a spread of a non-config value after the override', withConfig('{ ...cfg, schedule: HOURLY, ...metadata }')],
      // Catches: a block or line comment in front of the override hiding it from the field scan.
      ['2a: a block comment before the override', withConfig('{ ...cfg, /* note */ schedule: HOURLY }')],
      ['2b: a line comment above the override', withConfig('{\n  ...cfg,\n  // note\n  schedule: HOURLY,\n}')],
      // Catches: `defaults.schedule` passing as a forward because it ends in `.schedule` next to `...cfg`.
      ['3: a forward from a parameter that is not the caller config', withConfig('{ ...cfg, schedule: defaults.schedule }', 'cfg: Input, defaults: Defaults')],
      // Catches: an apostrophe in a comment opening a fake string, so brace matching lost the config and skipped it.
      ['5: an apostrophe in a comment inside the config object', withConfig(`{\n  ...cfg, // don't touch the cadence\n  schedule: HOURLY,\n}`)],
      // Catches: a regex like /\// in the wrapper config derailing the scan so the override after it went unseen.
      ['6a: a wrapper config holding a regex literal /\\//', withConfig(`{ ...cfg, parts: 'a/b'.split(/\\//), schedule: HOURLY }`)],
      // Catches: `{ cadence: schedule }` passing as a forward of the same-named field: the wrapper reads another field.
      ['7: a destructuring alias { cadence: schedule }', withConfig('{ key, schedule }', '{ cadence: schedule, key }: Input')],
    ] as const
    it.each(reported)('is reported, not passed — %s', (_name, src) => {
      const { entries, problems } = parseCronCalls(src)
      expect(entries).toEqual([])
      expect(problems).toEqual([amb])
    })

    it('6b: a call config the matcher cannot balance is reported, never skipped', () => {
      // Catches: a config whose brace matching fails (a `}` inside a regex literal) dropping the cron with no
      // problem, so a scheduled job runs unmonitored under a green guard. A `/\\//` regex still parses fine.
      const regex = parseCronCalls(`export const job = definePgCron({ key: 'job', schedule: '0 * * * *', re: /\\// })`)
      expect(regex.problems).toEqual([])
      expect(regex.entries).toEqual([{ constName: 'job', mode: 'pg_cron', key: 'job', schedule: '0 * * * *' }])
      const direct = parseCronCalls(`export const job = definePgCron({ key: 'job', schedule: '0 * * * *', re: /}/ })`)
      expect(direct.entries).toEqual([])
      expect(direct.problems).toEqual(['registry.ts: could not find a balanced {...}) for const job — unbalanced braces'])
      const viaWrapper = parseCronCalls(withConfig('{ ...cfg }').replace(call, `export const job = mk({ key: 'job', schedule: '0 * * * *', re: /}/ })`))
      expect(viaWrapper.entries).toEqual([])
      expect(viaWrapper.problems).toEqual(['registry.ts: could not find a balanced {...}) for const job — unbalanced braces'])
    })

    it('4: a direct forward from the config parameter with no spread is a plain pass-through', () => {
      // Catches (positive control): the hardening reporting a plain `key: cfg.key, schedule: cfg.schedule` forward.
      const { entries, problems } = parseCronCalls(withConfig('{ key: cfg.key, schedule: cfg.schedule }'))
      expect(problems).toEqual([])
      expect(entries).toEqual([{ constName: 'job', mode: 'pg_cron', key: 'job', schedule: '0 * * * *' }])
    })

    it('8: a `$` in a neighbouring name is not read as the schedule field', () => {
      // Catches: `schedule$raw: x` / `$schedule: x` matched as a binding named `schedule` (an unanchored
      // identifier match), reporting a wrapper that never touches `schedule` — or mistaking it for the forward.
      for (const config of ['{ ...cfg, schedule$raw: HOURLY }', '{ ...cfg, $schedule: HOURLY }']) {
        const { entries, problems } = parseCronCalls(withConfig(config))
        expect(problems).toEqual([])
        expect(entries).toEqual([{ constName: 'job', mode: 'pg_cron', key: 'job', schedule: '0 * * * *' }])
      }
    })
  })

  it('a wrapper call whose key is not a literal is reported loudly, never dropped', () => {
    const src = `
function mk(key: string) {
  return definePgCron({ key, label: 'L', schedule: '0 * * * *' })
}
export const z = mk('z')`
    expect(parseCronCalls(src).problems).toEqual(['registry.ts: could not parse key/schedule for const z'])
  })

  it('an arrow-function wrapper taking a config object is a definer too', () => {
    const src = `
const mk = (cfg: Input) => defineHeartbeatCron({ ...cfg, defaultStaleHours: 2 })
export const w = mk(${cfg('w')})`
    const { entries, problems } = parseCronCalls(src)
    expect(problems).toEqual([])
    expect(entries).toEqual([{ constName: 'w', mode: 'heartbeat', key: 'w', schedule: '0 * * * *' }])
  })

  it('a registry entry that merely calls a definer is not mistaken for a wrapper', () => {
    const src = `export const a = defineHeartbeatCron(${cfg('a')})\nexport const b = a`
    expect([...resolveDefiners(src).keys()].sort()).toEqual(['defineHeartbeatCron', 'definePgCron'])
  })
})

describe('annotated hand-written literals', () => {
  it('parses a `: PgCronCron = {` literal as pg_cron (used to vanish: only `: HeartbeatCron` matched)', () => {
    const src = `export const p: PgCronCron = {\n  key: 'p',\n  schedule: '5 * * * *',\n}`
    expect(parseHandWrittenLiterals(src).entries).toEqual([{ constName: 'p', mode: 'pg_cron', key: 'p', schedule: '5 * * * *' }])
  })

  it('parses a `: MonitoredCron = {` literal using its declared mode, and reports a missing mode', () => {
    const ok = `export const m: MonitoredCron = { key: 'm', schedule: '5 * * * *', mode: 'heartbeat' }`
    expect(parseHandWrittenLiterals(ok).entries).toEqual([{ constName: 'm', mode: 'heartbeat', key: 'm', schedule: '5 * * * *' }])
    const bad = `export const m: MonitoredCron = { key: 'm', schedule: '5 * * * *' }`
    expect(parseHandWrittenLiterals(bad).problems).toEqual(['registry.ts: could not parse mode for hand-written const m'])
  })

  it('an unlisted `: PgCronCron` literal is flagged by analyzeRegistry', () => {
    const src = `
export const p: PgCronCron = { key: 'p', schedule: '5 * * * *' }
export const MONITORED_CRONS: MonitoredCron[] = [
]`
    expect(analyzeRegistry(src).problems).toContain(
      `registry.ts: const p ('p') is defined but NOT in MONITORED_CRONS — it is silently unmonitored`,
    )
  })
})

describe('fail-closed backstop and reverse membership check', () => {
  it('flags a top-level const holding key: and schedule: that no parser recognised', () => {
    // Catches: a shape the parsers do not know (`satisfies`) being invisible.
    const src = `
export const odd = { key: 'odd', schedule: '0 * * * *' } satisfies HeartbeatCron
export const MONITORED_CRONS: MonitoredCron[] = [
  odd,
]`
    const { problems } = analyzeRegistry(src)
    expect(problems.some((p) => p.includes('const odd holds both') && p.includes('no cron parser recognised'))).toBe(true)
  })

  it('does not double-report a const a parser already attempted and reported', () => {
    const src = `export const foo = defineHeartbeatCron({ key: "foo", schedule: '0 * * * *' })`
    expect(findUnrecognisedCronConsts(src, ['foo'])).toEqual([])
  })

  it('ignores consts that have only one of key:/schedule:, and comments mentioning them', () => {
    const src = `
// a doc comment: key: 'x', schedule: 'y'
export const other = { key: 'k' }
export const third = { schedule: 's' }`
    expect(findUnrecognisedCronConsts(src, [])).toEqual([])
  })

  it('flags a MONITORED_CRONS member that is not a defined cron (stale or misspelled)', () => {
    // Catches: a typo/stale name in the array passing the guard because only
    // defined -> listed was ever checked.
    const src = `
export const real = defineHeartbeatCron({ key: 'real', schedule: '0 * * * *' })
export const MONITORED_CRONS: MonitoredCron[] = [
  real,
  ghost,
]`
    const { problems } = analyzeRegistry(src)
    expect(problems).toEqual([
      `registry.ts: MONITORED_CRONS lists 'ghost' but no cron const named ghost was parsed from this file — a stale/misspelled name or a shape the guard does not recognise`,
    ])
  })
})
