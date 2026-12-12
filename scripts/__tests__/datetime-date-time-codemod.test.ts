// PR E Task E3a — the codemod's CALLEES table: formatDatePHT / formatTimestampDatePHT / formatPhtTimeIso JSX children
// become <PhtDate> / <PhtTime>, formatPhtDateTime keeps becoming <PhtDateTime>. One test per rule.
import { describe, it, expect } from 'vitest'
import { jsxSites, rewriteJsx, CALLEES } from '../codemods/datetime-presets.mjs'

type Kept = { id: string; reason: string }
const PHT = `import { formatDatePHT } from '@/lib/datetime/pht'\n`
const conv = (file: string, src: string, opts?: { callees?: string[] }) => {
  const r = jsxSites(file, src, opts)
  return { ...r, out: rewriteJsx(file, src, r.sites) as string }
}
const reasons = (r: { kept: Kept[] }) => r.kept.map((k) => k.reason)
const wrap = (imp: string, body: string) => `${imp}export const R = ({ r }: any) => <td>${body}</td>\n`

describe('CALLEES table', () => {
  it('maps the four callees to their component, input mode and modules', () => {
    expect(CALLEES).toEqual({
      formatPhtDateTime: { component: 'PhtDateTime', module: '@/components/datetime/PhtDateTime', helperModule: '@/lib/datetime/pht-datetime' },
      formatDatePHT: { component: 'PhtDate', inputMode: 'ymd', module: '@/components/datetime/PhtDate', helperModule: '@/lib/datetime/pht' },
      formatTimestampDatePHT: { component: 'PhtDate', inputMode: 'instant', module: '@/components/datetime/PhtDate', helperModule: '@/lib/datetime/pht' },
      formatPhtTimeIso: { component: 'PhtTime', inputMode: 'value', module: '@/components/datetime/PhtTime', helperModule: '@/lib/datetime/pht' },
    })
  })
})

describe('E3a — each callee converts', () => {
  it('formatDatePHT(v) → <PhtDate ymd={v} />', () => {
    const r = conv('app/a.tsx', wrap(PHT, '{formatDatePHT(r.day)}'))
    expect(r.sites).toEqual([expect.objectContaining({ callee: 'formatDatePHT', component: 'PhtDate', inputMode: 'ymd', valueText: 'r.day', opts: {} })])
    expect(r.out).toBe(wrap(`import { PhtDate } from '@/components/datetime/PhtDate'\n`, '<PhtDate ymd={r.day} />'))
  })
  it('formatTimestampDatePHT(v) → <PhtDate instant={v} /> (no month prop when the call has none)', () => {
    const r = conv('app/a.tsx', wrap(`import { formatTimestampDatePHT } from '@/lib/datetime/pht'\n`, '{formatTimestampDatePHT(r.at)}'))
    expect(r.sites[0]).toEqual(expect.objectContaining({ callee: 'formatTimestampDatePHT', component: 'PhtDate', inputMode: 'instant', opts: {} }))
    expect(r.out).toContain('<td><PhtDate instant={r.at} /></td>')
  })
  it("formatTimestampDatePHT(v, { month: 'short' }) → month=\"short\"; 'long' is written too", () => {
    const imp = `import { formatTimestampDatePHT } from '@/lib/datetime/pht'\n`
    expect(conv('app/a.tsx', wrap(imp, "{formatTimestampDatePHT(r.at, { month: 'short' })}")).out).toContain('<PhtDate instant={r.at} month="short" />')
    expect(conv('app/a.tsx', wrap(imp, "{formatTimestampDatePHT(r.at, { month: 'long' })}")).out).toContain('<PhtDate instant={r.at} month="long" />')
    expect(conv('app/a.tsx', wrap(imp, '{formatTimestampDatePHT(r.at, {})}')).out).toContain('<PhtDate instant={r.at} />')
  })
  it('formatPhtTimeIso(v) → <PhtTime value={v} />, hour12 only when the call passes it', () => {
    const imp = `import { formatPhtTimeIso } from '@/lib/datetime/pht'\n`
    const plain = conv('app/a.tsx', wrap(imp, '{formatPhtTimeIso(r.at)}'))
    expect(plain.sites[0]).toEqual(expect.objectContaining({ callee: 'formatPhtTimeIso', component: 'PhtTime', inputMode: 'value', opts: {} }))
    expect(plain.out).toBe(wrap(`import { PhtTime } from '@/components/datetime/PhtTime'\n`, '<PhtTime value={r.at} />'))
    expect(conv('app/a.tsx', wrap(imp, '{formatPhtTimeIso(r.at, false)}')).out).toContain('<PhtTime value={r.at} hour12={false} />')
    expect(conv('app/a.tsx', wrap(imp, '{formatPhtTimeIso(r.at, true)}')).out).toContain('<PhtTime value={r.at} hour12={true} />')
  })
  it('formatPhtDateTime still → <PhtDateTime> (unchanged output)', () => {
    const r = conv('app/a.tsx', wrap(`import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\n`, "{formatPhtDateTime(r.at, 'medium')}"))
    expect(r.sites[0]).toEqual(expect.objectContaining({ callee: 'formatPhtDateTime', component: 'PhtDateTime', preset: 'medium' }))
    expect(r.out).toBe(wrap(`import { PhtDateTime } from '@/components/datetime/PhtDateTime'\n`, '<PhtDateTime value={r.at} preset="medium" />'))
  })
})

describe('E3a — arguments', () => {
  const TS = `import { formatTimestampDatePHT } from '@/lib/datetime/pht'\n`
  const TI = `import { formatPhtTimeIso } from '@/lib/datetime/pht'\n`
  it('keeps a month that is not a string literal', () => {
    expect(reasons(conv('app/a.tsx', wrap(TS, '{formatTimestampDatePHT(r.at, { month: r.m })}')))).toEqual(['options are not a literal'])
  })
  it('keeps an options object with any key besides month, a spread or a non-object', () => {
    expect(reasons(conv('app/a.tsx', wrap(TS, "{formatTimestampDatePHT(r.at, { month: 'short', year: 'numeric' })}")))).toEqual(['options are not a literal'])
    expect(reasons(conv('app/a.tsx', wrap(TS, "{formatTimestampDatePHT(r.at, { era: 'short' })}")))).toEqual(['options are not a literal'])
    expect(reasons(conv('app/a.tsx', wrap(TS, "{formatTimestampDatePHT(r.at, { month: 'short', era: 'long' })}")))).toEqual(['options are not a literal'])
    expect(reasons(conv('app/a.tsx', wrap(TS, '{formatTimestampDatePHT(r.at, { ...r.o })}')))).toEqual(['options are not a literal'])
    expect(reasons(conv('app/a.tsx', wrap(TS, '{formatTimestampDatePHT(r.at, r.o)}')))).toEqual(['options are not a literal'])
  })
  it('keeps a month string that is neither short nor long', () => {
    expect(reasons(conv('app/a.tsx', wrap(TS, "{formatTimestampDatePHT(r.at, { month: 'narrow' })}")))).toEqual(['options are not a literal'])
  })
  it('keeps a hour12 that is not a boolean literal', () => {
    expect(reasons(conv('app/a.tsx', wrap(TI, '{formatPhtTimeIso(r.at, r.h)}')))).toEqual(['hour12 is not a literal'])
  })
  it('keeps extra arguments, a missing value and a spread', () => {
    const D = `import { formatDatePHT } from '@/lib/datetime/pht'\n`
    expect(conv('app/a.tsx', wrap(D, '{formatDatePHT(r.d, 1)}')).kept).toHaveLength(1)
    expect(conv('app/a.tsx', wrap(D, '{formatDatePHT(r.d, 1)}')).sites).toEqual([])
    expect(conv('app/a.tsx', wrap(TI, '{formatPhtTimeIso(r.at, true, 3)}')).sites).toEqual([])
    expect(conv('app/a.tsx', wrap(TS, "{formatTimestampDatePHT(r.at, { month: 'short' }, 3)}")).sites).toEqual([])
    expect(conv('app/a.tsx', wrap(D, '{formatDatePHT()}')).sites).toEqual([])
    expect(conv('app/a.tsx', wrap(D, '{formatDatePHT(...r.args)}')).sites).toEqual([])
  })
})

describe('E3a — the callee must BE the PHT helper (binding, never name)', () => {
  it('keeps a local function with the same name', () => {
    const src = `function formatDatePHT(d: string) { return d }\nexport const R = ({ r }: any) => <td>{formatDatePHT(r.d)}</td>\n`
    const r = conv('app/a.tsx', src)
    expect(reasons(r)).toEqual(['callee is not the PHT helper'])
    expect(r.out).toBe(src)
  })
  it('keeps a parameter with the same name', () => {
    const src = `export const R = ({ r }: any, formatPhtTimeIso: (s: string) => string) => <td>{formatPhtTimeIso(r.at)}</td>\n`
    expect(reasons(conv('app/a.tsx', src))).toEqual(['callee is not the PHT helper'])
  })
  it('keeps an import of that name from another module', () => {
    const src = wrap(`import { formatDatePHT } from '@/lib/other/format'\n`, '{formatDatePHT(r.d)}')
    expect(reasons(conv('app/a.tsx', src))).toEqual(['callee is not the PHT helper'])
    const wrongPht = wrap(`import { formatDatePHT } from '@/lib/datetime/pht-datetime'\n`, '{formatDatePHT(r.d)}')
    expect(reasons(conv('app/a.tsx', wrongPht))).toEqual(['callee is not the PHT helper'])
  })
  it('keeps a default import, an alias of another export and a type-only import', () => {
    expect(reasons(conv('app/a.tsx', wrap(`import formatDatePHT from '@/lib/datetime/pht'\n`, '{formatDatePHT(r.d)}')))).toEqual(['callee is not the PHT helper'])
    expect(reasons(conv('app/a.tsx', wrap(`import { todayPHT as formatDatePHT } from '@/lib/datetime/pht'\n`, '{formatDatePHT(r.d)}')))).toEqual(['callee is not the PHT helper'])
    expect(reasons(conv('app/a.tsx', wrap(`import type { formatDatePHT } from '@/lib/datetime/pht'\n`, '{formatDatePHT(r.d)}')))).toEqual(['callee is not the PHT helper'])
  })
  it('keeps a local const and a nested function that shadow the helper name (new callees)', () => {
    const constShadow = `import { formatDatePHT } from '@/lib/datetime/pht'\nexport const R = ({ r }: any) => {\n  const formatDatePHT = (d: string) => d\n  return <td>{formatDatePHT(r.d)}</td>\n}\n`
    expect(reasons(conv('app/a.tsx', constShadow))).toEqual(['callee is not the PHT helper'])
    const fnShadow = `import { formatTimestampDatePHT } from '@/lib/datetime/pht'\nexport const R = ({ r }: any) => {\n  function formatTimestampDatePHT(d: string) { return d }\n  return <td>{formatTimestampDatePHT(r.at)}</td>\n}\n`
    expect(reasons(conv('app/a.tsx', fnShadow))).toEqual(['callee is not the PHT helper'])
    const timeShadow = `import { formatPhtTimeIso } from '@/lib/datetime/pht'\nexport function R({ r }: any) {\n  const inner = () => { function formatPhtTimeIso(d: string) { return d } return <td>{formatPhtTimeIso(r.at)}</td> }\n  return inner()\n}\n`
    expect(reasons(conv('app/a.tsx', timeShadow))).toEqual(['callee is not the PHT helper'])
  })
  it('keeps a call that is the body of an arrow / a return value, not a JSX child (new callees)', () => {
    const arrow = wrap(PHT, '{r.rows.map((x: any) => <>{formatDatePHT(x.d)}</>)}')
    const a = conv('app/a.tsx', arrow)
    expect(a.sites).toEqual([])
    expect(reasons(a)).toEqual(['fragment is not inside a JSX element'])
    const ret = `import { formatPhtTimeIso } from '@/lib/datetime/pht'\nexport function R(x: string) {\n  return <>{formatPhtTimeIso(x)}</>\n}\n`
    const b = conv('app/a.tsx', ret)
    expect(b.sites).toEqual([])
    expect(reasons(b)).toEqual(['fragment is not inside a JSX element'])
    expect(b.out).toBe(ret)
  })
  it('keeps a call with no binding at all (global)', () => {
    expect(reasons(conv('app/a.tsx', `export const R = ({ r }: any) => <td>{formatDatePHT(r.d)}</td>\n`))).toEqual(['callee is not the PHT helper'])
  })
  it('applies to formatPhtDateTime too (local function / other module)', () => {
    const local = `function formatPhtDateTime(v: string, p: string) { return v }\nexport const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>\n`
    expect(reasons(conv('app/a.tsx', local))).toEqual(['callee is not the PHT helper'])
    const other = wrap(`import { formatPhtDateTime } from '@/lib/x/format'\n`, "{formatPhtDateTime(r.at, 'medium')}")
    expect(reasons(conv('app/a.tsx', other))).toEqual(['callee is not the PHT helper'])
  })
  it('accepts ./pht and ./pht-datetime inside lib/datetime/', () => {
    const inside = `import { formatDatePHT } from './pht'\nexport const R = ({ r }: any) => <td>{formatDatePHT(r.d)}</td>\n`
    expect(conv('lib/datetime/X.tsx', inside).sites).toHaveLength(1)
    expect(conv('lib/datetime/X.tsx', inside).out).toContain(`import { PhtDate } from '@/components/datetime/PhtDate'`)
    const dt = `import { formatPhtDateTime } from './pht-datetime'\nexport const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>\n`
    expect(conv('lib/datetime/X.tsx', dt).sites).toHaveLength(1)
    // …but only inside lib/datetime/
    expect(reasons(conv('app/a.tsx', inside))).toEqual(['callee is not the PHT helper'])
  })
  it('accepts an import that is aliased on the way in only if the CALLEE name is the helper (alias callee is not scanned)', () => {
    const src = wrap(`import { formatDatePHT as fmt } from '@/lib/datetime/pht'\n`, '{fmt(r.d)}')
    const r = conv('app/a.tsx', src)
    expect(r.sites).toEqual([])
    expect(r.kept).toEqual([])
  })
})

describe('E3a — jsxSites options', () => {
  it('callees filter limits what is scanned (default = all four)', () => {
    const src = `import { formatDatePHT } from '@/lib/datetime/pht'\nimport { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\nexport const R = ({ r }: any) => <p><b>{formatDatePHT(r.d)}</b><i>{formatPhtDateTime(r.at, 'medium')}</i></p>\n`
    expect(jsxSites('app/a.tsx', src).sites.map((s: { callee: string }) => s.callee)).toEqual(['formatDatePHT', 'formatPhtDateTime'])
    expect(jsxSites('app/a.tsx', src, { callees: ['formatPhtDateTime'] }).sites.map((s: { callee: string }) => s.callee)).toEqual(['formatPhtDateTime'])
  })
  it('an unknown callee name throws a clear error (even for a non-JSX file)', () => {
    expect(() => jsxSites('app/a.tsx', PHT, { callees: ['formatDatePHTT'] })).toThrow(/unknown callee "formatDatePHTT".*formatDatePHT/)
    expect(() => jsxSites('lib/a.ts', 'x', { callees: ['nope'] })).toThrow(/unknown callee "nope"/)
  })
  it('the existing parent rules apply to the new callees (sibling content in a flex parent is kept)', () => {
    const src = `${PHT}export const R = ({ r }: any) => <div className="flex gap-2">Due {formatDatePHT(r.d)}</div>\n`
    expect(reasons(conv('app/a.tsx', src))).toEqual(['flex/grid parent with sibling content'])
    const pdf = `import { Text } from '@react-pdf/renderer'\n${PHT}export const R = ({ r }: any) => <Text>{formatDatePHT(r.d)}</Text>\n`
    expect(reasons(conv('lib/x/Pdf.tsx', pdf))).toEqual(['React-PDF file'])
    const time = `${PHT}export const R = ({ r }: any) => <time>{formatDatePHT(r.d)}</time>\n`
    expect(reasons(conv('app/a.tsx', time))).toEqual(['parent is already a <time> (no nested <time>)'])
  })
})

describe('E3a — imports', () => {
  it('drops only the converted specifier from a shared helper import and keeps todayPHT', () => {
    const src = `import { formatDatePHT, todayPHT } from '@/lib/datetime/pht'\nexport const R = ({ r }: any) => <td title={todayPHT()}>{formatDatePHT(r.d)}</td>\n`
    expect(conv('app/a.tsx', src).out).toBe(`import { todayPHT } from '@/lib/datetime/pht'\nimport { PhtDate } from '@/components/datetime/PhtDate'\nexport const R = ({ r }: any) => <td title={todayPHT()}><PhtDate ymd={r.d} /></td>\n`)
  })
  it('keeps the helper specifier while another reference remains', () => {
    const src = `import { formatDatePHT } from '@/lib/datetime/pht'\nexport const R = ({ r }: any) => <td title={formatDatePHT(r.d)}>{formatDatePHT(r.d)}</td>\n`
    const out = conv('app/a.tsx', src).out
    expect(out).toContain(`import { formatDatePHT } from '@/lib/datetime/pht'\nimport { PhtDate } from '@/components/datetime/PhtDate'\n`)
    expect(out).toContain('<PhtDate ymd={r.d} />')
  })
  it('imports the component once for two sites and keeps the semicolon style', () => {
    const src = `import { formatDatePHT } from '@/lib/datetime/pht';\nexport const R = ({ r }: any) => <p><b>{formatDatePHT(r.a)}</b><i>{formatDatePHT(r.b)}</i></p>;\n`
    const out = conv('app/a.tsx', src).out
    expect(out).toBe(`import { PhtDate } from '@/components/datetime/PhtDate';\nexport const R = ({ r }: any) => <p><b><PhtDate ymd={r.a} /></b><i><PhtDate ymd={r.b} /></i></p>;\n`)
  })
  it('does not re-import a component that is already imported', () => {
    const src = `import { PhtDate } from '@/components/datetime/PhtDate'\nimport { formatDatePHT } from '@/lib/datetime/pht'\nexport const R = ({ r }: any) => <td>{formatDatePHT(r.d)}</td>\n`
    expect(conv('app/a.tsx', src).out).toBe(`import { PhtDate } from '@/components/datetime/PhtDate'\nexport const R = ({ r }: any) => <td><PhtDate ymd={r.d} /></td>\n`)
  })
  it('mixed file: PhtDateTime + PhtDate + PhtTime sites rewrite together and todayPHT stays', () => {
    const src = [
      `import { formatDatePHT, formatTimestampDatePHT, formatPhtTimeIso, todayPHT } from '@/lib/datetime/pht'`,
      `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'`,
      `export const R = ({ r }: any) => (`,
      `  <ul title={todayPHT()}>`,
      `    <li>{formatDatePHT(r.d)}</li>`,
      `    <li>{formatTimestampDatePHT(r.at, { month: 'short' })}</li>`,
      `    <li>{formatPhtTimeIso(r.at, false)}</li>`,
      `    <li>{formatPhtDateTime(r.at, 'medium')}</li>`,
      `  </ul>`,
      `)`,
      ``,
    ].join('\n')
    const r = conv('app/a.tsx', src)
    expect(r.sites).toHaveLength(4)
    expect(r.out).toBe([
      `import { todayPHT } from '@/lib/datetime/pht'`,
      `import { PhtDate } from '@/components/datetime/PhtDate'`,
      `import { PhtTime } from '@/components/datetime/PhtTime'`,
      `import { PhtDateTime } from '@/components/datetime/PhtDateTime'`,
      `export const R = ({ r }: any) => (`,
      `  <ul title={todayPHT()}>`,
      `    <li><PhtDate ymd={r.d} /></li>`,
      `    <li><PhtDate instant={r.at} month="short" /></li>`,
      `    <li><PhtTime value={r.at} hour12={false} /></li>`,
      `    <li><PhtDateTime value={r.at} preset="medium" /></li>`,
      `  </ul>`,
      `)`,
      ``,
    ].join('\n'))
  })
  it('is idempotent: a second run finds no sites and changes nothing', () => {
    const src = `import { formatDatePHT, formatPhtTimeIso } from '@/lib/datetime/pht'\nexport const R = ({ r }: any) => <p><b>{formatDatePHT(r.d)}</b><i>{formatPhtTimeIso(r.at)}</i></p>\n`
    const once = conv('app/a.tsx', src)
    expect(once.sites).toHaveLength(2)
    const twice = conv('app/a.tsx', once.out)
    expect(twice.sites).toEqual([])
    expect(twice.kept).toEqual([])
    expect(twice.out).toBe(once.out)
  })
})
