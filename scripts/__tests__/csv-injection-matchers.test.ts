// Unit test for the csv-injection guard's matchers
// (`scripts/lib/csv-injection-matchers.mjs`, used by `npm run lint:csv`).
//
// **Why this file exists: a false "no violations" here is not a lint nit, it's
// a live CSV/formula-injection hole.** A matcher that matches nothing prints
// the exact same cheerful ✔ as one that matches everything, so the assertions
// below are dominated by NEGATIVES — what must NOT satisfy each matcher, and
// the near-miss shapes that must stay clean. Two real silencers were found
// while this module was split out (both fixed, both regression-tested here):
//
//   1. `SHARED_IMPORT_RE` ran against raw file text, so the shared-escaper
//      NAME appearing only in a comment or a string (e.g. a `csv-ok:` marker
//      that explains "already escaped via escapeCsvCell elsewhere") counted
//      as "imports the shared escaper" and silently suppressed RULE B.
//   2. `csv-ok` accepted a bare marker with no reason, unlike every sibling
//      guard's opt-out (`wide-scope-ok:` / `replay-ok:` / `authz-ok:` /
//      `tap-ok:`), which all require one.
//
// Two leads were investigated and found NOT to be defects — pinned here as
// documented, deliberate behaviour rather than silently trusted:
//   • `ROW_JOIN_RE` only matches `.join(',')` (no space). Widening it to catch
//     `.join(', ')` / `.join(sep)` would false-positive on real files in this
//     tree that use those spellings to build human-readable display strings,
//     or that delegate actual CSV construction to an imported builder.
//   • The canonical-file exemption used `endsWith('lib/csv.ts')`, which would
//     also exempt `app/foo/lib/csv.ts`. No such file exists in the tree, but
//     the predicate is tightened to an exact match regardless — a security
//     exemption should not carry the same "loose endsWith" bug class this
//     guard exists to catch in application code.

import { describe, it, expect } from 'vitest'
import {
  QUOTE_DOUBLE_RE,
  SHARED_IMPORT_RE,
  CSV_OUTPUT_RE,
  ROW_JOIN_RE,
  OPT_OUT,
  isCanonicalFile,
  blankCommentsAndStrings,
  analyzeSource,
} from '../lib/csv-injection-matchers.mjs'

const hits = (path: string, src: string) => analyzeSource(path, src)
const rules = (path: string, src: string) => hits(path, src).map((v: any) => v.rule)

describe('QUOTE_DOUBLE_RE — RULE A fingerprint', () => {
  it('fires on the hand-rolled escaper in both quote styles', () => {
    expect(QUOTE_DOUBLE_RE.test(`replace(/"/g, '""')`)).toBe(true)
    expect(QUOTE_DOUBLE_RE.test(`replace(/"/g, "\"\"")`)).toBe(true)
  })

  it('fires with odd whitespace / line breaks around the arguments', () => {
    expect(QUOTE_DOUBLE_RE.test(`replace( /"/g , '""' )`)).toBe(true)
    expect(QUOTE_DOUBLE_RE.test(`replace(\n  /"/g,\n  '""'\n)`)).toBe(true)
  })

  it('does not fire on an unrelated .replace call', () => {
    // Strips the quote instead of doubling it — not the injection escaper.
    expect(QUOTE_DOUBLE_RE.test(`.replace(/"/g, '')`)).toBe(false)
  })

  it('does not fire on doubling a different character', () => {
    // Doubles single quotes, not the double quote CSV cells need escaped.
    expect(QUOTE_DOUBLE_RE.test(`replace(/'/g, "''")`)).toBe(false)
  })
})

describe('RULE B — all three conditions required', () => {
  const BASE_VIOLATION = `
    export function buildCsv(rows: Row[]) {
      const body = rows.map((r) => [r.a, r.b].join(',')).join('\\n')
      return new Response(body, { headers: { 'Content-Type': 'text/csv' } })
    }
  `

  it('fires when all three hold: emits CSV + inline row-join + no shared import', () => {
    expect(rules('app/x/route.ts', BASE_VIOLATION)).toEqual(['B'])
  })

  it('is clean when the shared escaper IS imported (missing condition: no-import)', () => {
    const src = `import { escapeCsvCell } from '@/lib/csv'\n` + BASE_VIOLATION
    expect(rules('app/x/route.ts', src)).toEqual([])
  })

  it('is clean when it never emits CSV (missing condition: CSV-output)', () => {
    const src = `
      export function buildRows(rows: Row[]) {
        return rows.map((r) => [r.a, r.b].join(',')).join('\\n')
      }
    `
    expect(rules('app/x/route.ts', src)).toEqual([])
  })

  it('is clean when it never joins rows inline (missing condition: row-join)', () => {
    const src = `
      export function buildCsv(rows: Row[]) {
        const body = rows.map((r) => \`\${r.a}|\${r.b}\`).toString()
        return new Response(body, { headers: { 'Content-Type': 'text/csv' } })
      }
    `
    expect(rules('app/x/route.ts', src)).toEqual([])
  })
})

describe('ROW_JOIN_RE — pinned narrowness (not a bug, see file header)', () => {
  it('matches the exact literal comma join', () => {
    expect(ROW_JOIN_RE.test(`.join(',')`)).toBe(true)
    expect(ROW_JOIN_RE.test(`.join(",")`)).toBe(true)
  })

  it('does NOT match a comma-space join — the common display-string idiom', () => {
    expect(ROW_JOIN_RE.test(`.join(', ')`)).toBe(false)
  })

  it('does NOT match a variable or named-constant separator', () => {
    expect(ROW_JOIN_RE.test(`.join(sep)`)).toBe(false)
    expect(ROW_JOIN_RE.test(`.join(DELIM)`)).toBe(false)
  })
})

describe('SHARED_IMPORT_RE — comment/string blindness (fixed via blankCommentsAndStrings)', () => {
  it('the raw regex DOES match a name mentioned only in a comment or string', () => {
    // This is the silencer: tested directly (not through analyzeSource), the
    // bare regex cannot tell a real import from a passing mention.
    expect(SHARED_IMPORT_RE.test('// TODO: use escapeCsvCell here instead')).toBe(true)
    expect(SHARED_IMPORT_RE.test(`const msg = "escapeCsvCell not used"`)).toBe(true)
  })

  it('blankCommentsAndStrings hides a comment-only mention from RULE B', () => {
    const src = `
      export function download(csv: string) {
        const blob = new Blob([csv], { type: 'text/csv' })
        // csv-ok: already escaped via escapeCsvCell in workforce-export.ts
        return [rowA, rowB].join(',')
      }
    `
    // The comment mentions escapeCsvCell, but there is no real import — and
    // the per-site csv-ok marker (with a reason) still exempts the join, so no
    // violation either way. The point pinned here is that the NAME MENTION
    // ALONE does not count: prove it by checking the blanked text directly.
    expect(SHARED_IMPORT_RE.test(blankCommentsAndStrings(src))).toBe(false)
    expect(rules('app/x/route.ts', src)).toEqual([]) // exempted via the real csv-ok marker
  })

  it('a real import still counts after blanking', () => {
    const src = `import { escapeCsvCell } from '@/lib/csv'\nconst x = 1`
    expect(SHARED_IMPORT_RE.test(blankCommentsAndStrings(src))).toBe(true)
  })

  it('a genuine violation is NOT masked by a stray comment mention (the actual fix)', () => {
    // No real import, no csv-ok marker — only a comment name-drop. Before the
    // fix this returned [] (silenced); after the fix it must flag RULE B.
    const src = `
      // escapeCsvCell exists but we are not using it here
      export function buildCsv(rows: Row[]) {
        const body = rows.map((r) => [r.a, r.b].join(',')).join('\\n')
        return new Response(body, { headers: { 'Content-Type': 'text/csv' } })
      }
    `
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
  })

  it('does not misread a JSX apostrophe as opening a string (opensString guard)', () => {
    // "McDonald's" / "couldn't" in JSX prose must not be treated as a string
    // start — that would eat everything up to the next quote, potentially
    // hiding a real import line further down the file.
    const src = `
      import { escapeCsvCell } from '@/lib/csv'
      export function Note() {
        return <p>McDonald's couldn't build this without escapeCsvCell.</p>
      }
    `
    expect(SHARED_IMPORT_RE.test(blankCommentsAndStrings(src))).toBe(true)
  })
})

describe('OPT_OUT — csv-ok requires a reason, matching sibling guards', () => {
  it('accepts a marker with a real reason', () => {
    expect(OPT_OUT.test('// csv-ok: downloads a server-produced CSV, already escaped')).toBe(true)
  })

  it('is NOT satisfied by a bare marker with no reason', () => {
    expect(OPT_OUT.test('// csv-ok')).toBe(false)
    expect(OPT_OUT.test('// csv-ok:')).toBe(false)
    expect(OPT_OUT.test('// csv-ok: ')).toBe(false)
  })

  it('RULE A: a bare csv-ok on the violation line does not suppress it', () => {
    const src = `const x = a.replace(/"/g, '""') // csv-ok`
    expect(rules('app/x.ts', src)).toEqual(['A'])
  })

  it('RULE A: csv-ok WITH a reason on the violation line suppresses it', () => {
    const src = `const x = a.replace(/"/g, '""') // csv-ok: legacy XLSX cell, not CSV output`
    expect(rules('app/x.ts', src)).toEqual([])
  })
})

describe('isCanonicalFile — exact match, not endsWith', () => {
  it('exempts the real canonical file', () => {
    expect(isCanonicalFile('lib/csv.ts')).toBe(true)
  })

  it('does NOT exempt a nested file that merely ends with lib/csv.ts', () => {
    // This is the hole the original `endsWith(CANONICAL)` predicate had.
    expect(isCanonicalFile('app/foo/lib/csv.ts')).toBe(false)
    expect(isCanonicalFile('packages/x/lib/csv.ts')).toBe(false)
  })

  it('does not exempt an unrelated csv.ts elsewhere in the tree', () => {
    expect(isCanonicalFile('lib/mcdo-stores/csv.ts')).toBe(false)
  })

  it('analyzeSource skips RULE A entirely for the canonical file', () => {
    const src = `export function escapeCsvCell(v: string) { return v.replace(/"/g, '""') }`
    expect(rules('lib/csv.ts', src)).toEqual([])
  })

  it('analyzeSource does NOT skip a lookalike nested lib/csv.ts', () => {
    const src = `export function escapeCsvCell(v: string) { return v.replace(/"/g, '""') }`
    expect(rules('app/foo/lib/csv.ts', src)).toEqual(['A'])
  })
})

describe('CSV_OUTPUT_RE', () => {
  it('matches the MIME type and the shared response helper', () => {
    expect(CSV_OUTPUT_RE.test(`type: 'text/csv'`)).toBe(true)
    expect(CSV_OUTPUT_RE.test(`return csvResponse(rows)`)).toBe(true)
  })

  it('does not match an unrelated content type', () => {
    expect(CSV_OUTPUT_RE.test(`type: 'application/json'`)).toBe(false)
  })
})

describe('scanner robustness', () => {
  it('reports the line the RULE A violation is actually on', () => {
    const src = `const a = 1\nconst b = 2\nconst c = x.replace(/"/g, '""')\n`
    expect(hits('app/x.ts', src)[0].line).toBe(3)
  })
})

// 🚨 The escaper fingerprint WRAPPED ACROSS LINES. `QUOTE_DOUBLE_RE` spells its
// gaps `\s*`, which matches a newline — and the test directly above asserts it
// does. But `analyzeSource` used to split the file into lines and test each one,
// so there was never a newline left inside a line for `\s*` to cross: the
// assertion passed while the driver could never reach the case. A fail-OPEN on
// a hand-rolled CSV escaper, which is the one thing RULE A exists to find.
//
// Both halves matter and they compound — a call only acquires a trailing comma
// when it is wrapped, so the shape a formatter actually produces was invisible
// twice over.
describe('RULE A across lines — the wrapped escaper', () => {
  const wrapped = [
    `const esc = (v) =>`,
    `  String(v).replace(`,
    `    /"/g,`,
    `    '""',`,
    `  )`,
  ].join('\n')

  it('catches the wrapped call, trailing comma and all', () => {
    const v = hits('app/x.ts', wrapped)
    expect(v.map((x) => x.rule)).toEqual(['A'])
    // reported where `replace(` starts, not where the string literal lands
    expect(v[0].line).toBe(2)
  })

  it('catches it without the trailing comma too', () => {
    expect(hits('app/x.ts', wrapped.replace(`'""',`, `'""'`)).map((x) => x.rule)).toEqual(['A'])
  })

  // The negative arm: the scan must not start reporting things that are not
  // the doubling fingerprint just because it now spans lines.
  it('still does not fire on the near-misses, wrapped or not', () => {
    expect(hits('app/x.ts', `const a = s.replace(\n  /"/g,\n  '',\n)`)).toEqual([])
    expect(hits('app/x.ts', `const a = s.replace(\n  /'/g,\n  "''",\n)`)).toEqual([])
    expect(hits('app/x.ts', `const a = String(v)`)).toEqual([])
  })

  // Once the scan spans lines, the reported line is mid-expression, so the
  // marker needs somewhere readable to live — otherwise the fix for one
  // unfalsifiable verdict introduces another.
  it('honours csv-ok on the reported line and in the block directly above it', () => {
    expect(hits('app/x.ts', wrapped.replace('String(v).replace(', 'String(v).replace( // csv-ok: ids only'))).toEqual([])
    expect(hits('app/x.ts', wrapped.replace('  String(v).replace(', '  // csv-ok: ids only\n  String(v).replace('))).toEqual([])
  })

  it('does NOT let a marker on an unrelated earlier statement leak', () => {
    const src = `// csv-ok: a different export entirely\nconst other = 1\n\n${wrapped}`
    expect(hits('app/x.ts', src).map((x) => x.rule)).toEqual(['A'])
  })
})

describe('RULE B — evaluated per .join(\',\') site, not once per file', () => {
  const GOOD = `
export function goodCsv(rows: Row[]) {
  return rows.map((r) => [r.a, r.b].map(escapeCsvCell).join(',')).join('\\n')
}
`
  const BAD = `
export function badCsv(rows: Row[]) {
  return rows.map((r) => [r.a, r.b].join(',')).join('\\n')
}
`
  const HEAD = `import { escapeCsvCell } from '@/lib/csv'\nconst T = 'text/csv'\n`

  it('a correct export no longer silences a second hand-rolled export in the same file', () => {
    // Catches: one escapeCsvCell import anywhere in the file hiding an
    // unescaped `.join(',')` CSV export beside it.
    const v = hits('app/x/route.ts', HEAD + GOOD + BAD)
    expect(v.map((x: any) => x.rule)).toEqual(['B'])
    expect(v[0].text).toContain("[r.a, r.b].join(',')")
    expect(v[0].line).toBe((HEAD + GOOD + BAD).split('\n').findIndex((l) => l.includes('[r.a, r.b].join')) + 1)
  })

  it('the escaped site on its own stays clean', () => {
    expect(rules('app/x/route.ts', HEAD + GOOD)).toEqual([])
  })

  it('a site routed through a same-file helper that escapes is clean, including helper-of-helper', () => {
    const src = HEAD + `
function cell(v: string) { return escapeCsvCell(v) }
function line(r: Row) { return [r.a, r.b].map(cell).join(',') }
export function csvOut(rows: Row[]) { return rows.map(line).join('\\n') }
`
    expect(rules('app/x/route.ts', src)).toEqual([])
  })

  it('a helper that never reaches an escaper does not make its callers clean', () => {
    const src = HEAD + `
function line(r: Row) { return [r.a, r.b].join(',') }
export function csvOut(rows: Row[]) { return rows.map(line).join('\\n') }
`
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
  })

  it('a csv-ok marker covers only its own site, not the whole file', () => {
    // Catches: a marker beside one export (or any comment mentioning it)
    // opting out every join in the file.
    const marked = `
export function setKey(ids: string[]) {
  // csv-ok: id set-equality key, not a CSV row
  return ids.join(',')
}
`
    const src = `const T = 'text/csv'\n` + marked + BAD
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
    expect(hits('app/x/route.ts', src)[0].text).toContain("[r.a, r.b].join(',')")
    expect(rules('app/x/route.ts', `const T = 'text/csv'\n` + marked)).toEqual([])
  })

  it('a trailing csv-ok on the site line opts that site out', () => {
    const src = `const T = 'text/csv'\nexport const k = (ids: string[]) => ids.join(',') // csv-ok: id key, not CSV\n`
    expect(rules('app/x/route.ts', src)).toEqual([])
  })

  it('a trailing csv-ok on a CODE line does not exempt the next statement', () => {
    // Catches: `const key = ids.join(',') // csv-ok: ...` followed directly by an
    // unescaped row join passing because the marker above it was read as covering it.
    const src = `const T = 'text/csv'\nexport function f(ids: string[], cells: string[]) {\n  const key = ids.join(',') // csv-ok: id key, not CSV\n  const row = cells.join(',')\n  return key + row\n}\n`
    const v = hits('app/x/route.ts', src)
    expect(v.map((x: any) => x.rule)).toEqual(['B'])
    expect(v[0].text).toContain('cells.join')
  })

  it('a live join inside a template-literal interpolation is still a site', () => {
    // Catches: blanking the whole template (interpolation included) hiding
    // `${cells.join(',')}` from the per-site check — a fail-open vs the old file-wide rule.
    const src = `const T = 'text/csv'\nexport function f(cells: string[]) {\n  const row = \`\${cells.join(',')}\\n\`\n  return row\n}\n`
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
  })

  it('a string literal right after return/case/else does not hide a live join', () => {
    // Catches: `return 'https://x/' + cells.join(',')` read as a line comment from
    // the URL's `//`, and `return 'Total,' + nums.join(',')` swallowed by a fake string.
    const url = `const T = 'text/csv'\nexport function f(cells: string[]) {\n  return 'https://x/' + cells.join(',')\n}\n`
    expect(rules('app/x/route.ts', url)).toEqual(['B'])
    const total = `const T = 'text/csv'\nexport function f(nums: string[]) {\n  return 'Total,' + nums.join(',')\n}\n`
    expect(rules('app/x/route.ts', total)).toEqual(['B'])
  })

  it('a quote inside a regex literal does not blank the join that follows', () => {
    // Catches: the `"` in `/[",\\n]/` opening a fake string that runs to the end of
    // the file, so the hand-rolled writer's join below it is never reported.
    const src = `const T = 'text/csv'\nfunction needsQuoting(v: string) { return /[",\\n]/.test(v) }\nexport function rowsToCsv(rows: string[][]) {\n  return rows.map((r) => r.join(',')).join('\\n')\n}\n`
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
    expect(blankCommentsAndStrings(src)).toContain('r.join(')
  })

  it('an escaper name inside a regex literal does not exempt a raw CSV export', () => {
    // Catches: `!/escapeCsvCell/.test(v)` counting as a call to the shared escaper, so
    // the hand-rolled `.join(',')` in the same function is accepted unescaped.
    const src = `const T = 'text/csv'\nexport function row(cells: string[]) { return cells.filter(v => !/escapeCsvCell/.test(v)).join(',') }\n`
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
    expect(blankCommentsAndStrings(src)).toContain('.join(')
    // Control: a real call still exempts the unit.
    const real = `const T = 'text/csv'\nexport function row(cells: string[]) { return cells.map(v => escapeCsvCell(v)).join(',') }\n`
    expect(rules('app/x/route.ts', real)).toEqual([])
  })

  it('a join(\',\') inside a comment is not a site; inside a string it is (fail closed)', () => {
    // Changed premise: liveness no longer depends on string scanning, so a join
    // quoted in a string literal now counts as a site (a false positive fixed with
    // a reasoned csv-ok), instead of being blanked away.
    const comment = `const T = 'text/csv'\n// docs: rows.join(',') is wrong\n/*\n * also rows.join(',')\n */\n`
    expect(rules('app/x/route.ts', comment)).toEqual([])
    const str = `const T = 'text/csv'\nexport const m = "a.join(',')"\n`
    expect(rules('app/x/route.ts', str)).toEqual(['B'])
  })

  it('a /* line inside a multi-line template literal does not mark later joins dead', () => {
    // Catches: a raw `/* not a comment` line inside a template opening a fake block
    // range that covers the live row join below it.
    const src = `const T = 'text/csv'\nexport const NOTE = \`\n/* not a comment\n\`\nexport function rowsToCsv(rows: string[][]) {\n  return rows.map((r) => r.join(',')).join('\\n')\n}\n`
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
  })

  it('JSX prose with / or a quote before a live join never hides it', () => {
    // Catches: `in`/`of` or `>` before a `/` opening a fake regex (or a quote a fake
    // string) that blanks the live join after it.
    const td = `const T = 'text/csv'\nexport const A = () => <td>Clock in / out {rows.join(',')} per day/night</td>\n`
    expect(rules('app/x/route.tsx', td)).toEqual(['B'])
    const btn = `const T = 'text/csv'\nexport const B = () => <p><b>Export</b> / <button>{cells.join(',')}</button></p>\n`
    expect(rules('app/x/route.tsx', btn)).toEqual(['B'])
    const quote = `const T = 'text/csv'\nexport const C = () => <p>Most of 'em: {cells.join(',')}</p>\n`
    expect(rules('app/x/route.tsx', quote)).toEqual(['B'])
  })
})
