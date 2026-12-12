// scripts/lib/datetime-join-matchers.mjs — the scanner behind `npm run lint:datetime-join`
// and the datetime-presets codemod. Spec §3.
import { describe, it, expect } from 'vitest'
import { checkFloors, FILE_FLOORS, FAMILY_FLOORS } from '../check-datetime-join.mjs'
import { scanSource, scanFile, runSelfTest, scanSetFrom, SELF_TEST, PREFILTER } from '../lib/datetime-join-matchers.mjs'

const rules = (src: string, file = 'x.tsx') => scanFile(file, src).findings.map((f: { rule: string }) => f.rule)

describe('self-test (runs before every guard scan)', () => {
  it('every negative fixture passes the PREFILTER, so it really exercises the scanner (not skipped)', () => {
    const skipped = SELF_TEST.filter((c: { expect: string | null; src: string }) => c.expect === null && !PREFILTER.test(c.src)).map((c: { name: string }) => c.name)
    expect(skipped).toEqual([])
  })
  it('every built-in fixture behaves', () => {
    expect(runSelfTest()).toEqual([])
  })
  it('covers every rule and both outcomes', () => {
    const expects = new Set(SELF_TEST.map((c: { expect: string | null }) => c.expect))
    for (const r of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', null]) expect(expects.has(r)).toBe(true)
  })
  it('fails closed: a parse-error fixture proves TypeScript parse diagnostics are still readable', () => {
    // scanSource reads TypeScript's internal sf.parseDiagnostics; a rename would make broken files scan clean.
    expect(SELF_TEST.some((c: { expect: string | null }) => c.expect === 'parse-error')).toBe(true)
    expect(runSelfTest()).toEqual([])
  })
})

describe('R1 combined', () => {
  it('flags dateStyle + timeStyle', () => {
    expect(rules(`new Date(x).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' })`)).toEqual(['R1'])
  })
  it('flags a const-held, spread-built options object', () => {
    expect(rules(`const B = { month: 'short', day: 'numeric' }\nexport const f = (d: Date) => d.toLocaleString('en-PH', { ...B, hour: 'numeric', timeZone: 'Asia/Manila' })`)).toEqual(['R1'])
  })
  it('flags toLocaleDateString carrying a time field and toLocaleTimeString carrying a date field', () => {
    expect(rules(`d.toLocaleDateString('en-PH', { day: 'numeric', hour: 'numeric', timeZone: 'Asia/Manila' })`)).toEqual(['R1'])
    expect(rules(`d.toLocaleTimeString('en-PH', { month: 'short', hour: 'numeric', timeZone: 'Asia/Manila' })`)).toEqual(['R1'])
  })
  it('flags Intl.DateTimeFormat with both halves, incl. formatToParts', () => {
    expect(rules(`new Intl.DateTimeFormat('en-PH', { month: 'short', hour: 'numeric' }).formatToParts(d).map((p) => p.value).join('')`)).toEqual(['R1'])
  })
  it('a key set to undefined counts as absent unless a later spread sets it', () => {
    expect(rules(`d.toLocaleString('en-PH', { month: 'short', hour: undefined, timeZone: 'Asia/Manila' })`)).toEqual([])
    expect(rules(`const H = { hour: 'numeric' }\nd.toLocaleString('en-PH', { month: 'short', hour: undefined, ...H })`)).toEqual(['R1'])
  })
})

describe('R2 implicit date+time', () => {
  it('flags toLocaleString whose options name only a zone / hour12', () => {
    expect(rules(`d.toLocaleString('en-PH', { timeZone: 'Asia/Manila' })`)).toEqual(['R2'])
    expect(rules(`d.toLocaleString('en-PH', { timeZone: 'Asia/Manila', hour12: false })`)).toEqual(['R2'])
  })
  it('does not flag number formatting', () => {
    expect(rules(`n.toLocaleString('en-PH', { maximumFractionDigits: 2 })`)).toEqual([])
    expect(rules(`amount.toLocaleString('en-PH', { style: 'currency', currency: 'PHP' })`)).toEqual([])
    expect(rules(`total.toLocaleString()`)).toEqual([])
  })
})

describe('R3 unverifiable', () => {
  it('flags a parameter, a mutated const, an exported const and a shadowing let', () => {
    expect(rules(`export function f(o: Intl.DateTimeFormatOptions) { return d.toLocaleDateString('en-PH', o) }`)).toEqual(['R3'])
    expect(rules(`const O: any = { month: 'short', timeZone: 'Asia/Manila' }\nO.hour = 'numeric'\nd.toLocaleString('en-PH', O)`)).toEqual(['R3'])
    expect(rules(`export const O = { month: 'short', timeZone: 'Asia/Manila' }\nd.toLocaleDateString('en-PH', O)`)).toEqual(['R3'])
    expect(rules(`const O = { month: 'short', timeZone: 'Asia/Manila' }\nfunction g() { let O = pick(); return d.toLocaleString('en-PH', O) }`)).toEqual(['R3'])
  })
  it('a parameter shadowing an outer const is its own binding (R3, never the outer literal)', () => {
    expect(rules(`const O = { month: 'short', timeZone: 'Asia/Manila' }\nfunction g(O: Intl.DateTimeFormatOptions) { return d.toLocaleDateString('en-PH', O) }`)).toEqual(['R3'])
    expect(rules(`const O = { month: 'short', timeZone: 'Asia/Manila' }\nconst g = (O: any) => d.toLocaleDateString('en-PH', O)`)).toEqual(['R3'])
    // the outer const stays resolvable for its own site (R1); only the shadowing site is R3
    expect(rules(`const O = { month: 'short', hour: 'numeric', timeZone: 'Asia/Manila' }\nconst a = d.toLocaleString('en-PH', O)\nfunction g(O: any) { return d.toLocaleDateString('en-PH', O) }`)).toEqual(['R1', 'R3'])
  })
  it('a maybe-present key that decides R2 vs nothing is R3', () => {
    expect(rules(`d.toLocaleString('en-PH', { hour: pick(), timeZone: 'Asia/Manila' })`)).toEqual(['R3'])
  })
  it('unresolved options on a syntactic number are not flagged', () => {
    expect(rules(`import { F } from './f'\nconst s = (a - b).toLocaleString('en-PH', F)`)).toEqual([])
  })
})

describe('R4 option-less on a Date', () => {
  it('flags inline and const-held Dates; not other receivers', () => {
    expect(rules(`new Date(x).toLocaleString()`)).toEqual(['R4'])
    expect(rules(`const now = new Date(x)\nnow.toLocaleString('en-PH')`)).toEqual(['R4'])
    expect(rules(`row.at.toLocaleString()`)).toEqual([])
  })
})

describe('discovery forms', () => {
  it('bracket access, Date.prototype .call / .apply, aliases of Intl.DateTimeFormat', () => {
    expect(rules(`d['toLocaleString']('en-PH', { dateStyle: 'medium', timeStyle: 'short' })`)).toEqual(['R1'])
    expect(rules(`Date.prototype.toLocaleString.call(d, 'en-PH', { dateStyle: 'medium', timeStyle: 'short' })`)).toEqual(['R1'])
    expect(rules(`Date.prototype.toLocaleString.apply(d, ['en-PH', { dateStyle: 'medium', timeStyle: 'short' }])`)).toEqual(['R1'])
    expect(rules(`Date.prototype.toLocaleString.apply(d, args)`)).toEqual(['R3'])
    expect(rules(`const F = Intl.DateTimeFormat\nnew F('en-PH', { month: 'short', hour: 'numeric' })`)).toEqual(['R1'])
    expect(rules(`const { DateTimeFormat: G } = Intl\nnew G('en-PH', { month: 'short', hour: 'numeric' })`)).toEqual(['R1'])
  })
  it('records optional chains, receiver text and the name line/column', () => {
    const r = scanSource('x.ts', `const s = row.at?.toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' })`, { keepNodes: true })
    expect(r.sites).toHaveLength(1)
    expect(r.sites[0].optional).toBe(true)
    expect(r.sites[0].receiverNode.getText(r.sf)).toBe('row.at')
    expect([r.sites[0].line, r.sites[0].column]).toEqual([1, 19])
  })
  it('counts every discovered call per family', () => {
    const r = scanFile('x.ts', `a.toLocaleString(); b.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }); new Intl.DateTimeFormat('en-PH')`)
    expect(r.seen).toEqual({ toLocaleString: 1, toLocaleDateString: 1, toLocaleTimeString: 0, DateTimeFormat: 1, newDate: 0 })
  })
})

describe('opt-out', () => {
  const combined = `d.toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' })`
  it('a reasoned real comment on the line or the line above exempts', () => {
    expect(rules(`${combined} // datetime-join-ok: CSV cell, never rendered in a browser`)).toEqual([])
    expect(rules(`// datetime-join-ok: CSV cell, never rendered in a browser\n${combined}`)).toEqual([])
    expect(rules(`const x = <p>\n  {/* datetime-join-ok: shown after a click */}\n  {${combined}}\n</p>`)).toEqual([])
  })
  it('an empty reason, a marker in a string, a marker in JSX text and tz-ok do not', () => {
    expect(rules(`${combined} // datetime-join-ok:`)).toEqual(['R1'])
    expect(rules(`const m = '// datetime-join-ok: in a string'; ${combined}`)).toEqual(['R1'])
    expect(rules(`const x = <p>// datetime-join-ok: jsx text\n{${combined}}</p>`)).toEqual(['R1'])
    expect(rules(`${combined} // tz-ok: zone pinned`)).toEqual(['R1'])
  })
  it('reports the empty marker', () => {
    expect(scanFile('x.ts', `${combined} // datetime-join-ok:`).findings[0].emptyMarker).toBe(true)
  })
})

describe('plumbing', () => {
  it('prefilter skips files without a date API name', () => {
    expect(scanFile('x.ts', 'const a = 1').skipped).toBe(true)
  })
  it('reports parse errors instead of scanning a partial tree', () => {
    expect(scanFile('x.ts', `d.toLocaleString('en-PH', { dateStyle: 'medium', ) )`).parseErrors.length).toBeGreaterThan(0)
  })
  it('scan set = app/components/lib/hooks source, no tests', () => {
    expect(scanSetFrom('lib/a.ts\nlib/__tests__/a.test.ts\napp/b.tsx\napp/c.spec.tsx\nhooks/d.mjs\ncomponents/e.css\nlib/f.test.ts\n')).toEqual(['lib/a.ts', 'app/b.tsx', 'hooks/d.mjs'])
  })
})

describe('R5 Date → text coercion', () => {
  it('flags template, String(), toString/toDateString/toTimeString and "" + d on a syntactic Date', () => {
    expect(rules('export const s = `${new Date(x)}`')).toEqual(['R5'])
    expect(rules('const d = new Date(x)\nexport const s = String(d)')).toEqual(['R5'])
    expect(rules('const d = new Date(x)\nexport const s = d.toString()')).toEqual(['R5'])
    expect(rules('export const s = new Date(x).toDateString()')).toEqual(['R5'])
    expect(rules('const d = new Date(x)\nexport const s = d.toTimeString()')).toEqual(['R5'])
    expect(rules("const d = new Date(x)\nexport const s = '' + d")).toEqual(['R5'])
    expect(rules("const d = new Date(x)\nexport const s = d + ''")).toEqual(['R5'])
  })
  it('does not flag ISO/UTC strings, numbers, getTime, or a shadowed non-Date d', () => {
    expect(rules('const d = new Date(x)\nexport const s = `${d.toISOString()} ${d.toUTCString()} ${d.getTime()}`')).toEqual([])
    // `new Date` elsewhere in the snippet: without it the PREFILTER skips the file and this asserts nothing
    expect(rules('const when = new Date(x)\nexport const s = `${n}_ds_count`')).toEqual([])
    expect(rules('const d = new Date(x)\nexport function f(d: string) { return `${d}_ds_count` }')).toEqual([])
  })
  it('respects lexical binding: nearest binding wins, in either direction', () => {
    // a local const of another type shadows the outer Date
    expect(rules('const d = new Date(x)\nexport function f() { const d = pick(); return `${d}` }')).toEqual([])
    expect(rules('const d = new Date(x)\nexport const f = () => { { const d = 5; return String(d) } }')).toEqual([])
    // a destructured / let / param binding of the same name is not a syntactic Date
    expect(rules('const d = new Date(x)\nexport const f = ({ d }: any) => `${d}`')).toEqual([])
    expect(rules('const d = new Date(x)\nexport function f() { let d = new Date(y); return String(d) }')).toEqual([])
    // the outer Date const is still seen from a nested scope that does not shadow it
    expect(rules('const d = new Date(x)\nexport function f(e: string) { return `${d} ${e}` }')).toEqual(['R5'])
    // a shadowing local that IS a Date is flagged through its own binding
    expect(rules('const d = 5\nexport function f() { const d = new Date(y); return String(d) }')).toEqual(['R5'])
    expect(rules('const d = 5\nexport function f() { return String(d) }')).toEqual([])
  })
})
describe('R5 opt-out', () => {
  it('a reasoned datetime-join-ok marker silences R5; the same text without it is R5', () => {
    const src = 'export const s = `${new Date(x)}`'
    expect(rules(src)).toEqual(['R5'])
    expect(rules(`// datetime-join-ok: log line\n${src}`)).toEqual([])
    expect(rules(`${src} // datetime-join-ok: log line`)).toEqual([])
  })
  it('an empty reason does not silence R5', () => {
    expect(rules('export const s = `${new Date(x)}` // datetime-join-ok:')).toEqual(['R5'])
  })
})
describe('R6 date-library import', () => {
  it('flags static, subpath, require and dynamic imports', () => {
    expect(rules("import { format } from 'date-fns'")).toEqual(['R6'])
    expect(rules("import format from 'date-fns/format'")).toEqual(['R6'])
    expect(rules("import dayjs from 'dayjs'")).toEqual(['R6'])
    expect(rules("import utc from 'dayjs/plugin/utc'")).toEqual(['R6'])
    expect(rules("export { DateTime } from 'luxon'")).toEqual(['R6'])
    expect(rules("const m = require('moment')")).toEqual(['R6'])
    expect(rules("export const tz = () => import('date-fns-tz')")).toEqual(['R6'])
    expect(rules("import mt from 'moment-timezone'")).toEqual(['R6'])
    expect(rules("import m = require('moment')")).toEqual(['R6'])
  })
  it('flags the scoped @date-fns/* packages (@date-fns/tz, @date-fns/utc)', () => {
    expect(rules("import { TZDate } from '@date-fns/tz'")).toEqual(['R6'])
    expect(rules("import { UTCDate } from '@date-fns/utc'")).toEqual(['R6'])
    expect(rules("import { tz } from '@date-fns/tz/tz'")).toEqual(['R6'])
  })
  it('does not flag react-day-picker or look-alikes', () => {
    // `new Date` makes the file pass the PREFILTER, so DATE_LIB is really consulted
    expect(rules("import { DayPicker } from 'react-day-picker'\nconst d = new Date(x)\nexport const t = d.getTime()")).toEqual([])
    expect(rules("import x from 'dayjs-ish'")).toEqual([])
    expect(rules("import x from '@date-fnsish/tz'\nconst d = new Date(x)\nexport const t = d.getTime()")).toEqual([])
  })
  it('opts out with a reason', () => {
    expect(rules("// datetime-join-ok: build script, never rendered\nimport { format } from 'date-fns'")).toEqual([])
  })
})
it('counts new Date( constructions for the R5 floor', () => {
  expect(scanFile('x.ts', 'const a = new Date(x); const b = new Date()').seen.newDate).toBe(2)
})

import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('check-datetime-join CLI', () => {
  const cli = (files: string[]) => spawnSync(process.execPath, ['scripts/check-datetime-join.mjs', ...files], { encoding: 'utf8' })
  it('exits 1 naming file:line:col and the rule; 0 on a clean file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dtj-'))
    const bad = join(dir, 'bad.ts')
    const good = join(dir, 'good.ts')
    writeFileSync(bad, `export const s = d.toLocaleString('en-PH', { timeZone: 'Asia/Manila' })\n`)
    writeFileSync(good, `export const s = d.toLocaleDateString('en-PH', { month: 'short', timeZone: 'Asia/Manila' })\n`)
    const r1 = cli([bad])
    expect(r1.status).toBe(1)
    expect(r1.stderr).toMatch(/bad\.ts:1:\d+ {2}\[R2\] toLocaleString/)
    expect(r1.stderr).toMatch(/formatPhtDateTime/)
    const r0 = cli([good])
    expect(r0.status, r0.stderr).toBe(0)
    expect(r0.stdout).toMatch(/✓ datetime-join guard: no violations/)
  })
  it('exits 1 on a parse error (a partial tree is not a scan)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dtj-'))
    const f = join(dir, 'broken.ts')
    writeFileSync(f, `d.toLocaleString('en-PH', { dateStyle: 'medium', ) )\n`)
    expect(cli([f]).status).toBe(1)
  })
  it('exits 1 naming an unreadable explicit file (a missing file is not a clean scan)', () => {
    const r = cli([join(tmpdir(), 'dtj-definitely-missing', 'nope.ts')])
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/nope\.ts: cannot read/)
  })
  it('exits 1 naming an unreadable explicit .tsx file, without a stack trace (the R7 advisory must not re-read it)', () => {
    const r = cli([join(tmpdir(), 'dtj-definitely-missing', 'nope.tsx')])
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/nope\.tsx: cannot read/)
    expect(r.stderr).not.toMatch(/ENOENT: no such file|at Object\.readFileSync|node:internal/)
  })
})

describe('checkFloors (anti-blindness floors of the full scan)', () => {
  const atFloor = () => ({ perRoot: { ...FILE_FLOORS }, seen: { ...FAMILY_FLOORS } })
  it('all counts at their floor → no errors', () => {
    const { perRoot, seen } = atFloor()
    expect(checkFloors(perRoot, seen)).toEqual([])
  })
  it('a root one below its floor → one error naming that root', () => {
    for (const root of Object.keys(FILE_FLOORS)) {
      const { perRoot, seen } = atFloor()
      perRoot[root as keyof typeof perRoot] -= 1
      const errs = checkFloors(perRoot, seen)
      expect(errs).toHaveLength(1)
      expect(errs[0]).toMatch(new RegExp(`^floor: ${root}/ scanned `))
    }
  })
  it('every root has a floor of at least 1 (a floor of 0 can never trip)', () => {
    for (const [root, floor] of Object.entries(FILE_FLOORS)) expect(floor, root).toBeGreaterThanOrEqual(1)
  })
  it('a hooks/ scan that saw 0 files → a floor error naming hooks/', () => {
    const { perRoot, seen } = atFloor()
    perRoot.hooks = 0
    expect(checkFloors(perRoot, seen)).toEqual([expect.stringMatching(/^floor: hooks\/ scanned 0 file\(s\) < \d+ — the scan went blind$/)])
  })
  it('a call family one below its floor → one error naming that family', () => {
    for (const fam of Object.keys(FAMILY_FLOORS)) {
      const { perRoot, seen } = atFloor()
      seen[fam as keyof typeof seen] -= 1
      const errs = checkFloors(perRoot, seen)
      expect(errs).toHaveLength(1)
      expect(errs[0]).toMatch(new RegExp(`^floor: ${fam} calls seen `))
    }
  })
  it('a fully blind scan reports every root and family', () => {
    const zero = { app: 0, components: 0, lib: 0, hooks: 0 }
    const none = { toLocaleString: 0, toLocaleDateString: 0, toLocaleTimeString: 0, DateTimeFormat: 0, newDate: 0 }
    expect(checkFloors(zero, none)).toHaveLength(Object.keys(FILE_FLOORS).length + Object.keys(FAMILY_FLOORS).length)
  })
})

describe('PREFILTER never skips a file the full scanner would flag (new-expression spellings)', () => {
  // R5 needs only a syntactic `new Date(...)` — no toLocale* / DateTimeFormat text — so the
  // prefilter alone decides whether these files are read.
  const SPELLINGS = [
    'new Date(x)',
    'new  Date(x)',
    'new\nDate(x)',
    'new\t\tDate(x)',
    'new (Date)(x)',
    'new ((Date))(x)',
    'new /* c */ Date(x)',
    'new // c\nDate(x)',
    'new (Date as any)(x)',
    'new (<any>Date)(x)',
    'new (Date!)(x)',
  ]
  for (const s of SPELLINGS) {
    it(`flags R5 for ${JSON.stringify(s)} (full scan and the prefiltered pipeline agree)`, () => {
      const src = `const d = ${s}\nexport const t = String(d)\n`
      expect(scanSource('a.ts', src).findings.map((f: { rule: string }) => f.rule)).toEqual(['R5'])
      const piped = scanFile('a.ts', src)
      expect(piped.skipped).toBe(false)
      expect(piped.findings.map((f: { rule: string }) => f.rule)).toEqual(['R5'])
      expect(piped.seen.newDate).toBe(1)
    })
  }
  it('still skips files with no Date construction at all', () => {
    for (const src of ['const a = 1', 'const m = new Map()\nconst n = new Set<Date>()', 'const x = renew\nDate.now()', 'const D = new DateLike(x)', 'const s = String(d)']) {
      expect(scanFile('a.ts', src).skipped).toBe(true)
    }
  })
  it('is not fooled by `new` followed by a non-Date identifier', () => {
    expect(scanFile('a.ts', 'const m = new Map(); const d = Date.now()').skipped).toBe(true)
  })
})
