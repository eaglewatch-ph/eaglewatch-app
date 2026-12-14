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
    // The row really goes through the escaper: an import that nothing calls is no
    // evidence for the join (#130), so the fixture routes the cells through it.
    const src = `import { escapeCsvCell } from '@/lib/csv'\n` + BASE_VIOLATION.replace('[r.a, r.b].join', '[r.a, r.b].map(escapeCsvCell).join')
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

  // ---- #130: the escaper evidence must belong to the individual join ----------
  const csv = (body: string) => HEAD + body
  const lineOf = (src: string, needle: string) => src.split('\n').findIndex((l) => l.includes(needle)) + 1

  it('one function with an escaped join and a raw join reports exactly the raw one', () => {
    // Catches: `safe.map(escapeCsvCell).join(',')` lending its function's escaper to
    // `raw.join(',')` beside it (the unit-wide "names an escaper" rule).
    const src = csv(`
export function both(safe: string[], raw: string[]) {
  const a = safe.map(escapeCsvCell).join(',')
  const b = raw.join(',')
  return a + b
}
`)
    const v = hits('app/x/route.ts', src)
    expect(v.map((x: any) => x.rule)).toEqual(['B'])
    expect(v[0].line).toBe(lineOf(src, 'raw.join'))
    expect(v[0].text).toBe("const b = raw.join(',')")
  })

  it('two nested export handlers in one component: the raw one is reported', () => {
    // Catches: one handler's escaped join covering a sibling handler in the same React component.
    const src = csv(`
export function Panel({ rows }: { rows: Row[] }) {
  const exportGood = () => {
    return [escapeCsvCell(rows[0].a), escapeCsvCell(rows[0].b)].join(',')
  }
  const exportBad = () => {
    return [rows[0].a, rows[0].b].join(',')
  }
  return null
}
`)
    const v = hits('app/x/Panel.tsx', src)
    expect(v.map((x: any) => x.rule)).toEqual(['B'])
    expect(v[0].line).toBe(lineOf(src, '[rows[0].a, rows[0].b]'))
  })

  it('an array literal with one raw element is not escaped', () => {
    // Catches: a half-escaped row (`[escapeCsvCell(a), b]`) passing because it names an escaper.
    const src = csv(`export const row = (a: string, b: string) => [escapeCsvCell(a), b].join(',')\n`)
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
    const all = csv(`export const row = (a: string, b: string) => [escapeCsvCell(a), 'N/A', 3, escapeCsvCell(b)].join(',')\n`)
    expect(rules('app/x/route.ts', all)).toEqual([])
  })

  it('an identifier receiver needs an escaped binding: const escaped is clean, raw / reassigned / mutated are not', () => {
    // Catches: `cells.join(',')` passing on the strength of an escaper elsewhere in the
    // function, when `cells` itself is raw, is overwritten with raw data, or is mutated.
    const f = (body: string) => csv(`export function f(a: string, raw: string[]) {\n${body}\n}\n`)
    expect(rules('app/x/route.ts', f(`  const cells = [escapeCsvCell(a)]\n  return cells.join(',')`))).toEqual([])
    expect(rules('app/x/route.ts', f(`  const cells = [a]\n  return cells.join(',')`))).toEqual(['B'])
    expect(rules('app/x/route.ts', f(`  let cells = [escapeCsvCell(a)]\n  cells = raw\n  return cells.join(',')`))).toEqual(['B'])
    expect(rules('app/x/route.ts', f(`  const cells = [escapeCsvCell(a)]\n  cells[0] = a\n  return cells.join(',')`))).toEqual(['B'])
    expect(rules('app/x/route.ts', f(`  const cells = [escapeCsvCell(a)]\n  cells.splice(0, 1, a)\n  return cells.join(',')`))).toEqual(['B'])
    // a binding declared AFTER the join does not count
    expect(rules('app/x/route.ts', f(`  const s = cells.join(',')\n  const cells = [escapeCsvCell(a)]\n  return s`))).toEqual(['B'])
    // two declarations (a nested scope reusing the name) is ambiguous
    expect(rules('app/x/route.ts', f(`  const cells = [escapeCsvCell(a)]\n  const g = () => {\n    const cells = [a]\n    return cells.join(',')\n  }\n  return cells.join(',') + g()`)).length).toBe(2)
  })

  it('a push-built binding: escaped pushes are clean, a raw push is reported', () => {
    // Catches: `const out = []` + a raw `out.push(a)` passing because the initializer `[]` is empty.
    const f = (push: string) => csv(`export function f(a: string, b: string) {\n  const out: string[] = []\n  out.push(${push})\n  return out.join(',')\n}\n`)
    expect(rules('app/x/route.ts', f('escapeCsvCell(a)'))).toEqual([])
    expect(rules('app/x/route.ts', f('escapeCsvCell(a), escapeCsvCell(b)'))).toEqual([])
    expect(rules('app/x/route.ts', f('a'))).toEqual(['B'])
    expect(rules('app/x/route.ts', f('escapeCsvCell(a), b'))).toEqual(['B'])
  })

  it('a ternary receiver is escaped only when every branch is (the experience-export shape)', () => {
    // Catches: `(c ? [escapeCsvCell(a)] : [b]).join(',')` passing because ONE branch escapes.
    const t = (alt: string) => csv(`export function f(c: boolean, a: string, b: string) {\n  const years = escapeCsvCell(a)\n  return (c\n    ? [escapeCsvCell(a), years]\n    : ${alt}\n  ).join(',')\n}\n`)
    expect(rules('app/x/route.ts', t('[escapeCsvCell(b), years]'))).toEqual([])
    expect(rules('app/x/route.ts', t('[b, years]'))).toEqual(['B'])
  })

  it('a call to a same-file escaping helper as the receiver is clean; a non-escaping helper is not', () => {
    // Catches: the "input helper" route (`rowCells(r).join(',')`) either failing closed on a
    // correct export, or vouching for a helper that never escapes.
    const src = csv(`
function rowCells(r: Row) { return [escapeCsvCell(r.a), escapeCsvCell(r.b)] }
function rawCells(r: Row) { return [r.a, r.b] }
export function good(r: Row) { return rowCells(r).join(',') }
export function bad(r: Row) { return rawCells(r).join(',') }
`)
    const v = hits('app/x/route.ts', src)
    expect(v.map((x: any) => x.line)).toEqual([lineOf(src, 'rawCells(r).join')])
  })

  // ---- #131: a name that merely matches the helper must not count --------------
  it('a parameter that shadows the helper name is not the helper', () => {
    // Catches: `\bcell\b` in the function making its own parameter `cell` count as the
    // same-file escaper `cell`, so `rows.map(cell).join(',')` over raw data passes.
    const src = csv(`
function cell(v: string) { return escapeCsvCell(v) }
export function badCsv(rows: string[], cell: (v: string) => string) {
  return rows.map(cell).join(',')
}
export function badArr(cell: string, other: string) {
  return [cell, other].join(',')
}
`)
    const v = hits('app/x/route.ts', src)
    expect(v.map((x: any) => x.line)).toEqual([lineOf(src, 'rows.map(cell)'), lineOf(src, '[cell, other]')])
  })

  it('a property or local that shares the helper name is not the helper', () => {
    // Catches: `row.cell` / a local `const cell` read as a reference to the helper `cell`.
    const prop = csv(`
function cell(v: string) { return escapeCsvCell(v) }
export function p(rows: string[], row: { cell: (v: string) => string }) {
  return rows.map(row.cell).join(',')
}
`)
    expect(rules('app/x/route.ts', prop)).toEqual(['B'])
    const local = csv(`
function cell(v: string) { return escapeCsvCell(v) }
export function l(rows: string[]) {
  const cell = (v: string) => v
  return rows.map(cell).join(',')
}
`)
    expect(rules('app/x/route.ts', local)).toEqual(['B'])
  })

  // ---- #142: a star-led / //-led line inside a template literal is live code ---
  it('a star-led line inside a template literal does not hide a live join', () => {
    // Catches: `/* header` at a line start inside a template opening a fake block range, so
    // the `* ${row.join(',')}` line that really executes was read as comment text.
    const src = `const T = 'text/csv'\nexport const out = (row: string[]) => \`\n/* header\n* \${row.join(',')}\`\n`
    const v = hits('app/x/route.ts', src)
    expect(v.map((x: any) => x.rule)).toEqual(['B'])
    expect(v[0].line).toBe(4)
  })

  it('a //-led line inside a template literal does not hide a live join', () => {
    // Catches: a template line starting `//` being read as a line comment over `${row.join(',')}`.
    const src = `const T = 'text/csv'\nexport const out = (row: string[]) => \`\n// \${row.join(',')}\`\n`
    const v = hits('app/x/route.ts', src)
    expect(v.map((x: any) => x.rule)).toEqual(['B'])
    expect(v[0].line).toBe(3)
  })

  it('a real block comment or // comment containing a join is still not a site', () => {
    // Guards the other direction: the #142 fix must not make real comments live.
    const src = `const T = 'text/csv'\n/*\n * rows.join(',')\n */\n// rows.join(',')\nexport const x = 1\n`
    expect(rules('app/x/route.ts', src)).toEqual([])
  })

  // ---- review round 1 (PR #155): fail-open holes in the per-join check ---------
  it('R1-B1: optional / whitespace-separated indexed access is an index, not an array literal', () => {
    // Catches: `rows?.[0].join(',')` / `rows [0].join(',')` read as the literal `[0]` and passed raw.
    const f = (recv: string) => csv(`export function f(rows: string[][]) {\n  return ${recv}.join(',')\n}\n`)
    expect(rules('app/x/route.ts', f('rows?.[0]'))).toEqual(['B'])
    expect(rules('app/x/route.ts', f('rows [0]'))).toEqual(['B'])
    expect(rules('app/x/route.ts', f('rows\n    [0]'))).toEqual(['B'])
    // a real array literal after a keyword stays clean
    expect(rules('app/x/route.ts', csv(`export function g(a: string) {\n  return [escapeCsvCell(a), 'x'].join(',')\n}\n`))).toEqual([])
  })

  it('R1-F1: an optional call or a generic call is not a grouping that only checks its argument', () => {
    // Catches: `raw.concat?.([escapeCsvCell(a)]).join(",")` / `withExtras<string>([...]).join(",")` passing
    // because only the parenthesised argument was validated.
    const opt = csv(`export function f(raw: string[], a: string) {\n  return raw.concat?.([escapeCsvCell(a)]).join(',')\n}\n`)
    expect(rules('app/x/route.ts', opt)).toEqual(['B'])
    // The argument is an inline all-constant array (a bare binding name would be rejected as an
    // escaping use anyway), so only the generic-call handling can make this a finding; the same
    // array joined directly is clean.
    const gen = csv(`export function g(withExtras: <T>(x: T[]) => T[]) {\n  return withExtras<string>(['a', 'b']).join(',')\n}\n`)
    expect(rules('app/x/route.ts', gen)).toEqual(['B'])
    const direct = csv(`export function g() {\n  return ['a', 'b'].join(',')\n}\n`)
    expect(rules('app/x/route.ts', direct)).toEqual([])
  })

  it('R1-B2: a map callback passes only when every returned branch is an escaper call or constant', () => {
    // Catches: `rows.map(v => c ? escapeCsvCell(v) : v)` passing because one branch names the escaper.
    const m = (cb: string) => csv(`export function f(rows: string[], c: boolean) {\n  return rows.map(${cb}).join(',')\n}\n`)
    expect(rules('app/x/route.ts', m('(v) => escapeCsvCell(v)'))).toEqual([])
    expect(rules('app/x/route.ts', m('(v) => c ? escapeCsvCell(v) : "n/a"'))).toEqual([])
    expect(rules('app/x/route.ts', m('(v) => { const s = String(v); return escapeCsvCell(s) }'))).toEqual([])
    expect(rules('app/x/route.ts', m('(v) => c ? escapeCsvCell(v) : v'))).toEqual(['B'])
    expect(rules('app/x/route.ts', m('(v) => escapeCsvCell(v) + v'))).toEqual(['B'])
    expect(rules('app/x/route.ts', m('(v) => { if (c) return v; return escapeCsvCell(v) }'))).toEqual(['B'])
    expect(rules('app/x/route.ts', m('(v) => { escapeCsvCell(v); return v }'))).toEqual(['B'])
  })

  it('R1-B3: a same-file helper is trusted only when what it returns is escaped', () => {
    // Catches: `function rowCells(r) { return [escapeCsvCell(r.a), r.b] }` registered as an
    // escaping helper because it calls an escaper somewhere, so its raw cell passes.
    const arr = csv(`
function rowCells(r: Row) { return [escapeCsvCell(r.a), r.b] }
export function bad(r: Row) { return rowCells(r).join(',') }
`)
    expect(rules('app/x/route.ts', arr)).toEqual(['B'])
    const cellHelper = csv(`
function cell(v: string, c: boolean) { return c ? escapeCsvCell(v) : v }
export function bad(rows: string[]) { return rows.map(cell).join(',') }
export function bad2(a: string, b: string) { return [cell(a, true), b].join(',') }
`)
    expect(rules('app/x/route.ts', cellHelper)).toEqual(['B', 'B'])
    const ok = csv(`
function rowCells(r: Row) { return [escapeCsvCell(r.a), 'x'] }
export function good(r: Row) { return rowCells(r).join(',') }
`)
    expect(rules('app/x/route.ts', ok)).toEqual([])
  })

  it('R1-B4: an array whose binding escapes through an alias or a call argument is not escaped', () => {
    // Catches: `const alias = cells; alias.push(raw)` (and fill / push.apply) writing raw data
    // that the push scan on the name `cells` never sees.
    const f = (body: string) => csv(`export function f(a: string, raw: string) {\n  const cells: string[] = []\n${body}\n  return cells.join(',')\n}\n`)
    expect(rules('app/x/route.ts', f(`  cells.push(escapeCsvCell(a))`))).toEqual([])
    expect(rules('app/x/route.ts', f(`  const alias = cells\n  alias.push(raw)`))).toEqual(['B'])
    expect(rules('app/x/route.ts', f(`  cells.fill(raw)`))).toEqual(['B'])
    expect(rules('app/x/route.ts', f(`  cells.push.apply(cells, [raw])`))).toEqual(['B'])
    expect(rules('app/x/route.ts', f(`  mutate(cells, raw)`))).toEqual(['B'])
  })

  it('R1-B5: a nested function declaration with the helper name shadows the helper', () => {
    // Catches: `function cell(v) { return v }` inside the function counted as a call of the
    // top-level escaping helper `cell`, so `rows.map(cell).join(',')` over raw data passes.
    const src = csv(`
function cell(v: string) { return escapeCsvCell(v) }
export function bad(rows: string[]) {
  function cell(v: string) { return v }
  return rows.map(cell).join(',')
}
`)
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
  })

  it('R1-B6: a tagged template literal is a template: its // and star-led lines are live', () => {
    // Catches: the backtick after a tag (`String.raw\``) not opening a template, so a
    // `// ${rows.join(',')}` line inside it was blanked as a comment.
    const slash = `const T = 'text/csv'\nexport const out = (rows: string[]) => String.raw\`\n// \${rows.join(',')}\`\n`
    expect(hits('app/x/route.ts', slash).map((x: any) => x.line)).toEqual([3])
    const star = `const T = 'text/csv'\nexport const out = (rows: string[]) => String.raw\`\n/* header\n* \${rows.join(',')}\`\n`
    expect(hits('app/x/route.ts', star).map((x: any) => x.line)).toEqual([4])
    const call = `const T = 'text/csv'\nexport const out = (rows: string[]) => tag(1)\`\n// \${rows.join(',')}\`\n`
    expect(hits('app/x/route.ts', call).map((x: any) => x.line)).toEqual([3])
  })

  // ---- review round 2 (PR #155) -------------------------------------------------
  it('R2-B1: an array helper may return a fully escaped local array', () => {
    // Catches: `const cells = [escapeCsvCell(v)]; return cells` never making a helper (the
    // returned name itself was judged as an escaping use), pushing authors to csv-ok opt-outs.
    const good = csv(`
function rowCells(v: string) {
  const cells = [escapeCsvCell(v)]
  return cells
}
export function ok(v: string) { return rowCells(v).join(',') }
`)
    expect(rules('app/x/route.ts', good)).toEqual([])
    // other uses of the local still count: a raw push before the return keeps it raw
    const raw = csv(`
function rowCells(v: string, r: string) {
  const cells = [escapeCsvCell(v)]
  cells.push(r)
  return cells
}
export function bad(v: string, r: string) { return rowCells(v, r).join(',') }
`)
    expect(rules('app/x/route.ts', raw)).toEqual(['B'])
  })

  it('R2-B2: a constant string return branch is not an empty return', () => {
    // Catches: `if (!v) return ''; return escapeCsvCell(v)` reported because the blanked
    // string made `return ''` look like a bare return.
    const cb = csv(`export function f(rows: string[]) {\n  return rows.map((v) => { if (!v) return 'n/a'; return escapeCsvCell(v) }).join(',')\n}\n`)
    expect(rules('app/x/route.ts', cb)).toEqual([])
    const helper = csv(`
function cell(v: string) {
  if (!v) return ''
  return escapeCsvCell(v)
}
export function g(rows: string[]) { return rows.map(cell).join(',') }
`)
    expect(rules('app/x/route.ts', helper)).toEqual([])
    // a truly bare return is still unreadable (reported)
    const bare = csv(`export function f(rows: string[]) {\n  return rows.map((v) => { if (!v) return; return escapeCsvCell(v) }).join(',')\n}\n`)
    expect(rules('app/x/route.ts', bare)).toEqual(['B'])
  })

  // ---- review round 3 (PR #155) -------------------------------------------------
  it('R3-B1: a helper returning the same escaped local array from two returns is clean', () => {
    // Catches: an early `return cells` plus a final `return cells` — each was judged as an
    // escaping use of the other, so the helper never qualified.
    const src = csv(`
function rowCells(v: string, extra: string, short: boolean) {
  const cells = [escapeCsvCell(v)]
  if (short) return cells
  cells.push(escapeCsvCell(extra))
  return cells
}
export function ok(v: string, extra: string) { return rowCells(v, extra, false).join(',') }
`)
    expect(rules('app/x/route.ts', src)).toEqual([])
  })

  it('R3-F1: a raw push nested inside the returned expression is still checked', () => {
    // Catches: `return cells.reverse(cells.push(r))` — the push runs before the reverse, so a
    // raw `r` is joined; the return-operand exemption must cover only the bare returned name.
    const src = csv(`
function rowCells(v: string, r: string) {
  const cells = [escapeCsvCell(v)]
  return cells.reverse(cells.push(r))
}
export function bad(v: string, r: string) { return rowCells(v, r).join(',') }
`)
    expect(rules('app/x/route.ts', src)).toEqual(['B'])
  })

  it('#162: a comment between `=>` and a block body does not turn the block into a concise operand', () => {
    // Catches: `rows.map(v => /* format cell */ { return escapeCsvCell(v) })` reported as RULE B
    // because the `{` was looked for in raw text, stopped at the `/`, and the block was judged
    // as a concise expression. Control: the same callback returning raw `v` still flags.
    const f = (cb: string) => csv(`export function f(rows: string[]) {\n  return rows.map(${cb}).join(',')\n}\n`)
    expect(rules('app/x/route.ts', f('v => /* format cell */ { return escapeCsvCell(v) }'))).toEqual([])
    expect(rules('app/x/route.ts', f('(v) => // format cell\n { return escapeCsvCell(v) }'))).toEqual([])
    expect(rules('app/x/route.ts', f('v => /* format cell */ { return v }'))).toEqual(['B'])
    expect(rules('app/x/route.ts', f('(v) => // format cell\n { return v }'))).toEqual(['B'])
  })

  it('#160: a callback that can receive the array itself is not a pure read', () => {
    // Catches: `cells.forEach((c, i, arr) => { arr[i] = raw })` — the callback's array parameter
    // is an alias whose raw write was never analysed, so an unescaped cell was joined as clean.
    const h = (use: string) => csv(`
export function f(a: string, raw: string) {
  const cells: string[] = []
  cells.push(escapeCsvCell(a))
  ${use}
  return cells.join(',')
}
`)
    const mutate = 'function mutate(c: string, i: number, arr: string[]) { arr[i] = c }\n'
    expect(rules('app/x/route.ts', h('cells.forEach((c, i, arr) => { arr[i] = raw })'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h('cells.reduce((acc, c, i, arr) => { arr[i] = raw; return acc }, 0)'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h('cells.map(function (c, i, arr) { arr[i] = raw; return c })'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h('cells.forEach((...args) => { args[2][0] = raw })'))).toEqual(['B'])
    expect(rules('app/x/route.ts', mutate + h('cells.forEach(mutate)'))).toEqual(['B'])
    // R1-B1: a function literal reaches the array through `arguments`, or `this` when a thisArg is passed
    expect(rules('app/x/route.ts', h('cells.forEach(function () { arguments[2][0] = raw })'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h('cells.forEach(function () { this[0] = raw }, cells)'))).toEqual(['B'])
    // R2-B1: any `function` literal is unanalysable — a return type holding braces hides the real body
    expect(rules('app/x/route.ts', h('cells.forEach(function (): { ok: boolean } { arguments[2][0] = raw })'))).toEqual(['B'])
    // R2-B2: a comment or long gap between the name (or `]`) and `(` does not hide the call
    expect(rules('app/x/route.ts', h("cells['forEach'] /* note */ ((c, i, arr) => { arr[i] = raw })"))).toEqual(['B'])
    expect(rules('app/x/route.ts', h(`cells.forEach /* ${'long note '.repeat(6)}*/ ((c, i, arr) => { arr[i] = raw })`))).toEqual(['B'])
    // R3-B1: a gap or `?.` before the push/unshift `(` must not drop the check of its arguments
    const gap = `/* ${'long note '.repeat(6)}*/`
    for (const m of ['push', 'unshift']) {
      expect(rules('app/x/route.ts', h(`cells.${m} ${gap} (raw)`))).toEqual(['B'])
      expect(rules('app/x/route.ts', h(`cells.${m}?.(raw)`))).toEqual(['B'])
      expect(rules('app/x/route.ts', h(`cells.${m} ${gap} (escapeCsvCell(raw))`))).toEqual([])
    }
    // R1-B2: an optional call, an optional receiver and a computed method name take the same callback check
    expect(rules('app/x/route.ts', h('cells.forEach?.((c, i, arr) => { arr[i] = raw })'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h('cells?.forEach((c, i, arr) => { arr[i] = raw })'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h("cells['forEach']((c, i, arr) => { arr[i] = raw })"))).toEqual(['B'])
    // controls: a callback that declares at most the element and the index stays a pure read
    expect(rules('app/x/route.ts', h('cells.map((c) => c.trim())'))).toEqual([])
    expect(rules('app/x/route.ts', h('cells.forEach((c, i) => { void c; void i })'))).toEqual([])
    expect(rules('app/x/route.ts', h('cells.reduce((acc, c, i) => acc + c.length + i, 0)'))).toEqual([])
    expect(rules('app/x/route.ts', h('cells.some(async c => c === raw)'))).toEqual([])
    expect(rules('app/x/route.ts', h('cells.forEach(function (c) { void c; void this }, undefined)'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h('cells.forEach(function (c) { void c })'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h('cells.forEach((c) => { void c })'))).toEqual([])
    expect(rules('app/x/route.ts', h('cells.forEach?.((c) => { void c })'))).toEqual([])
    expect(rules('app/x/route.ts', h('void cells[0]'))).toEqual([])
  })

  it('R3-B2: a concise arrow returning a string literal is read from its raw operand', () => {
    // Catches: `rows.map(() => 'n/a')` reported because the blanked string made the operand empty,
    // and `(v) => "x" + escapeCsvCell(v)` being judged from the `+` instead of the whole operand.
    const f = (cb: string) => csv(`export function f(rows: string[]) {\n  return rows.map(${cb}).join(',')\n}\n`)
    expect(rules('app/x/route.ts', f(`() => 'n/a'`))).toEqual([])
    expect(rules('app/x/route.ts', f(`(v) => "x" + escapeCsvCell(v)`))).toEqual(['B'])
  })

  // ---- review round 4 (PR #155) -------------------------------------------------
  it('R4-F1: a `return NAME` inside a nested function is not the helper\'s own return', () => {
    // Catches: `function leak() { return cells }` handing out an alias that `leak().push(r)`
    // writes raw data through, with the nested return exempted like the helper's own.
    const decl = csv(`
function rowCells(v: string, r: string) {
  const cells = [escapeCsvCell(v)]
  function leak() { return cells }
  leak().push(r)
  return cells
}
export function bad(v: string, r: string) { return rowCells(v, r).join(',') }
`)
    expect(rules('app/x/route.ts', decl)).toEqual(['B'])
    const arrow = csv(`
function rowCells(v: string, r: string) {
  const cells = [escapeCsvCell(v)]
  const leak = () => { return cells }
  leak().push(r)
  return cells
}
export function bad(v: string, r: string) { return rowCells(v, r).join(',') }
`)
    expect(rules('app/x/route.ts', arrow)).toEqual(['B'])
  })

  it('R5-B1: a helper returning an escaped local from try and catch is clean', () => {
    // Catches: `try { … return cells } catch { return cells }` — the `catch {` block (no
    // parenthesised binding) read as a nested function, so the own return lost its exemption.
    const h = (catchHead: string) => csv(`
function rowCells(v: string) {
  const cells = [escapeCsvCell(v)]
  try {
    return cells
  } ${catchHead} {
    return cells
  }
}
export function f(v: string) { return rowCells(v).join(',') }
`)
    expect(rules('app/x/route.ts', h('catch'))).toEqual([])
    expect(rules('app/x/route.ts', h('catch (e)'))).toEqual([])
  })

  it('R4-B1: a returned local in parens or a ternary arm is still the value; nested uses are not', () => {
    // Catches: `return (cells)` / `return enabled ? cells : []` rejected as an escaping use.
    const h = (ret: string) => csv(`
function rowCells(v: string, r: string, enabled: boolean) {
  const cells = [escapeCsvCell(v)]
  return ${ret}
}
export function f(v: string, r: string) { return rowCells(v, r, true).join(',') }
`)
    expect(rules('app/x/route.ts', h('(cells)'))).toEqual([])
    expect(rules('app/x/route.ts', h('enabled ? cells : []'))).toEqual([])
    expect(rules('app/x/route.ts', h('enabled ? (cells) : cells'))).toEqual([])
    // the R3-F1 shape stays reported
    expect(rules('app/x/route.ts', h('cells.reverse(cells.push(r))'))).toEqual(['B'])
    expect(rules('app/x/route.ts', h('enabled ? cells.reverse(cells.push(r)) : []'))).toEqual(['B'])
  })
})
