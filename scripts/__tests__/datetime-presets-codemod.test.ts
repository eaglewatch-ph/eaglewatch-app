// scripts/codemods/datetime-presets.mjs — spec §2. Pure functions only; the CLI does the IO.
import { describe, it, expect } from 'vitest'
import { mapSignature, formatOverrides, manifestEntries, applyToSource, mergeBSource, jsxSites, rewriteJsx, writeJsxManifest, phtElements, matchJsxSites, PASS_THROUGH, parseManifestFlag, JSX_MANIFEST_PATH } from '../codemods/datetime-presets.mjs'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LEGACY_SHAPES } from '../lib/pht-datetime-cases.mjs'

const M = `timeZone: 'Asia/Manila'`
const apply = (file: string, src: string) => {
  const { entries, errors } = manifestEntries(file, src)
  expect(errors).toEqual([])
  return applyToSource(file, src, entries)
}

describe('mapSignature', () => {
  it('maps every legacy shape of every preset', () => {
    for (const [preset, shapes] of Object.entries(LEGACY_SHAPES)) for (const shape of shapes as object[]) {
      expect(mapSignature({ locale: 'en-PH', options: { ...shape, timeZone: 'Asia/Manila' } })).toEqual({ preset, overrides: {} })
    }
  })
  it('turns hour12:false and timeZone:UTC into ONE overrides object; drops the defaults', () => {
    expect(mapSignature({ locale: 'en-PH', options: { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: false } }))
      .toEqual({ preset: 'mediumSeconds', overrides: { hour12: false, timeZone: 'UTC' } })
    expect(mapSignature({ locale: 'en-PH', options: { timeZone: 'Asia/Manila', hour12: true } })).toEqual({ preset: 'numeric', overrides: {} })
  })
  it('a 2-digit-hour shape has no preset any more (PR B merged them into the numeric-hour ones)', () => {
    expect(mapSignature({ locale: 'en-PH', options: { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila' } }).error).toMatch(/no preset/)
  })
  it('fails loudly on anything else', () => {
    expect(mapSignature({ locale: 'en-US', options: { timeZone: 'Asia/Manila' } }).error).toMatch(/locale/)
    expect(mapSignature({ locale: 'en-PH', options: { hourCycle: 'h23', timeZone: 'Asia/Manila' } }).error).toMatch(/hourCycle/)
    expect(mapSignature({ locale: 'en-PH', options: { dateStyle: 'medium', timeStyle: 'short' } }).error).toMatch(/timeZone/)
    expect(mapSignature({ locale: 'en-PH', options: { month: 'long', hour: 'numeric', timeZone: 'Asia/Manila' } }).error).toMatch(/no preset/)
    expect(mapSignature({ locale: 'en-PH', options: { timeZone: 'Europe/Paris' } }).error).toMatch(/timeZone/)
  })
  it('formatOverrides orders hour12 before timeZone', () => {
    expect(formatOverrides({})).toBe('')
    expect(formatOverrides({ timeZone: 'UTC', hour12: false })).toBe(`, { hour12: false, timeZone: 'UTC' }`)
  })
  it('formatOverrides renders a non-default fallback, quoted and escaped', () => {
    expect(formatOverrides({ fallback: '' })).toBe(", { fallback: '' }")
    expect(formatOverrides({ fallback: '—' })).toBe('')
    expect(formatOverrides({ hour12: false, fallback: "it's" })).toBe(", { hour12: false, fallback: 'it\\'s' }")
  })
})

describe('manifestEntries', () => {
  it('records the complete signature, verbatim receiver and preset', () => {
    const { entries } = manifestEntries('app/x.tsx', `'use client'\nexport const s = (r: any) => new Date(r.at).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', ${M} })`)
    expect(entries).toEqual([expect.objectContaining({ id: 'app/x.tsx:2:45', receiver: 'new Date(r.at)', locale: 'en-PH', options: { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' }, preset: 'medium', overrides: {}, rule: 'R1', form: 'member' })])
  })
  it('errors on R3, R4, a non-literal locale and an unmappable shape — naming the site', () => {
    expect(manifestEntries('a.ts', `export const f = (o: any) => d.toLocaleString('en-PH', o)`).errors[0]).toMatch(/^a\.ts:1:\d+ .*unverifiable/)
    expect(manifestEntries('a.ts', `export const s = new Date(x).toLocaleString()`).errors[0]).toMatch(/option-less/)
    expect(manifestEntries('a.ts', `export const s = d.toLocaleString(L, { dateStyle: 'medium', timeStyle: 'short', ${M} })`).errors[0]).toMatch(/locale/)
    expect(manifestEntries('a.ts', `export const s = d.toLocaleString('en-PH', { month: 'long', hour: 'numeric', ${M} })`).errors[0]).toMatch(/no preset/)
  })
  it('skips opted-out sites', () => {
    expect(manifestEntries('a.ts', `export const s = d.toLocaleString('en-PH', { ${M} }) // datetime-join-ok: CSV cell`).entries).toEqual([])
  })
})

describe('applyToSource', () => {
  it('rewrites inline, keeps the receiver verbatim, inserts the import after directive + imports', () => {
    const src = `'use client'\nimport { x } from 'y'\n\nexport const s = (r: any) => new Date(r.at).toLocaleString('en-PH', {\n  dateStyle: 'medium', timeStyle: 'short', ${M},\n})\n`
    expect(apply('app/x.tsx', src).text).toBe(`'use client'\nimport { x } from 'y'\nimport { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\n\nexport const s = (r: any) => formatPhtDateTime(new Date(r.at), 'medium')\n`)
  })
  it('inserts after a directive when there are no imports, and uses ./pht-datetime inside lib/datetime', () => {
    expect(apply('app/x.tsx', `'use server'\nexport const s = d.toLocaleString('en-PH', { ${M} })\n`).text)
      .toBe(`'use server'\n\nimport { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\nexport const s = formatPhtDateTime(d, 'numeric')\n`)
    expect(apply('lib/datetime/pht.ts', `export const s = (d: Date) => d.toLocaleString('en-PH', { ${M}, hour12: false })\n`).text)
      .toBe(`import { formatPhtDateTime } from './pht-datetime'\n\nexport const s = (d: Date) => formatPhtDateTime(d, 'numeric', { hour12: false })\n`)
  })
  it('two sites on one line', () => {
    const out = apply('a.ts', `export const s = [a.toLocaleString('en-PH', { ${M} }), b.toLocaleString('en-PH', { dateStyle: 'short', timeStyle: 'short', ${M} })]\n`).text
    expect(out).toContain(`[formatPhtDateTime(a, 'numeric'), formatPhtDateTime(b, 'short')]`)
  })
  it('deletes an options const used only by rewritten sites', () => {
    const out = apply('a.ts', `const FMT = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ${M} } as const\nexport const s = d.toLocaleString('en-PH', FMT)\n`).text
    expect(out).not.toContain('FMT')
    expect(out).toContain(`formatPhtDateTime(d, 'monthDay')`)
  })
  it('keeps a const still used elsewhere', () => {
    const src = `const FMT = { month: 'short', ${M} } as const\nexport const a = d.toLocaleDateString('en-PH', FMT)\nexport const b = d.toLocaleString('en-PH', { ...FMT, day: 'numeric', hour: 'numeric', minute: '2-digit' })\n`
    const out = apply('a.ts', src).text
    expect(out).toContain('const FMT')
    expect(out).toContain(`d.toLocaleDateString('en-PH', FMT)`)
    expect(out).toContain(`formatPhtDateTime(d, 'monthDay')`)
  })
  it('keeps an options const that a non-rewritten reference still reads (mutation: allRewritten forced true)', () => {
    const src = `const FMT = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ${M} } as const\nexport const s = d.toLocaleString('en-PH', FMT)\nexport const k = e.toLocaleString('en-PH', FMT) // datetime-join-ok: CSV cell\n`
    const out = apply('a.ts', src).text
    expect(out).toContain('const FMT')
    expect(out).toContain(`e.toLocaleString('en-PH', FMT)`)
    expect(out).toContain(`formatPhtDateTime(d, 'monthDay')`)
  })
  it('optional chain keeps undefined for a null receiver', () => {
    const out = apply('a.ts', `export const s = (r: any) => r.at?.toLocaleString('en-PH', { ${M} })\n`).text
    expect(out).toContain(`(r.at == null ? undefined : formatPhtDateTime(r.at, 'numeric'))`)
  })
  it('optional chain on a complex receiver is refused', () => {
    const src = `export const s = (r: any) => pick(r)?.toLocaleString('en-PH', { ${M} })\n`
    const { entries } = manifestEntries('a.ts', src)
    expect(() => applyToSource('a.ts', src, entries)).toThrow(/optional call on a complex receiver/)
  })
  it('Intl formatter const used only as X.format(arg): rewrites every use and deletes the const', () => {
    const src = `const PHT = new Intl.DateTimeFormat('en-PH', {\n  ${M},\n  month: 'short', day: 'numeric', year: 'numeric',\n  hour: 'numeric', minute: '2-digit', hour12: false,\n})\nexport const f = (a: { at: string }) => PHT.format(new Date(a.at))\n`
    const out = apply('components/x.tsx', src).text
    expect(out).not.toContain('Intl.DateTimeFormat')
    expect(out).toContain(`formatPhtDateTime(new Date(a.at), 'medium', { hour12: false })`)
  })
  it('Intl formatter const used any other way is refused at manifest time', () => {
    const { errors } = manifestEntries('a.ts', `const F = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short', ${M} })\nexport const g = F\n`)
    expect(errors[0]).toMatch(/Intl formatter/)
  })
  it('is idempotent: a second apply changes nothing', () => {
    const src = `export const s = d.toLocaleString('en-PH', { ${M} })\n`
    const { entries } = manifestEntries('a.ts', src)
    const once = applyToSource('a.ts', src, entries)
    const twice = applyToSource('a.ts', once.text, entries)
    expect(twice).toEqual({ text: once.text, changed: 0, already: true })
  })
  it('throws on drift (the file changed since the manifest)', () => {
    const src = `export const s = d.toLocaleString('en-PH', { ${M} })\n`
    const { entries } = manifestEntries('a.ts', src)
    expect(() => applyToSource('a.ts', src.replace('d.', 'e.'), entries)).toThrow(/does not match manifest/)
    expect(() => applyToSource('a.ts', src + src.replace('s =', 't ='), entries)).toThrow(/manifest has 1 site/)
  })
})

// Fix round 1 — review findings: no silent wrong rewrite.
describe('applyToSource — fix round 1', () => {
  const FMT_DECL = `const FMT = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ${M} } as const`
  const IMP = `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'`

  it('1. refuses an optional chain that continues past the call', () => {
    const src = `export const s = (r: any) => r.at?.toLocaleString('en-PH', { ${M} }).trim()\n`
    const { entries } = manifestEntries('a.ts', src)
    expect(() => applyToSource('a.ts', src, entries)).toThrow(/^a\.ts:1: optional chain continues past the call — rewrite by hand$/)
    const src2 = `export const s = (r: any) => r.at?.toLocaleString('en-PH', { ${M} })!.length\n`
    expect(() => applyToSource('a.ts', src2, manifestEntries('a.ts', src2).entries)).toThrow(/optional chain continues past the call/)
    const src3 = `export const s = (r: any) => r.at?.toLocaleString('en-PH', { ${M} })['length']\n`
    expect(() => applyToSource('a.ts', src3, manifestEntries('a.ts', src3).entries)).toThrow(/optional chain continues past the call/)
  })
  it('1b. a parenthesised optional call ends the chain, so it is still rewritten', () => {
    expect(apply('a.ts', `export const s = (r: any) => (r.at?.toLocaleString('en-PH', { ${M} })).trim()\n`).text)
      .toBe(`${IMP}\n\nexport const s = (r: any) => ((r.at == null ? undefined : formatPhtDateTime(r.at, 'numeric'))).trim()\n`)
  })

  it('2. deletes only the const\'s own lines; every neighbouring comment survives byte-for-byte', () => {
    const src = `import { x } from 'y'\nconst A = 1 // keep me\n// about FMT\n${FMT_DECL}\nexport const s = d.toLocaleString('en-PH', FMT)\n`
    expect(apply('a.ts', src).text).toBe(`import { x } from 'y'\n${IMP}\nconst A = 1 // keep me\n// about FMT\nexport const s = formatPhtDateTime(d, 'monthDay')\n`)
  })
  it('2b. keeps the const when other code shares its line, or a comment trails it', () => {
    const shared = `${FMT_DECL}; export const k = 1\nexport const s = d.toLocaleString('en-PH', FMT)\n`
    expect(apply('a.ts', shared).text).toContain(FMT_DECL)
    const trailing = `${FMT_DECL} // tz-ok: shared\nexport const s = d.toLocaleString('en-PH', FMT)\n`
    expect(apply('a.ts', trailing).text).toContain(`${FMT_DECL} // tz-ok: shared`)
  })
  it('2c. the Intl formatter const is removed the same way, comments kept', () => {
    const src = `// the formatter\nconst PHT = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short', ${M} })\nexport const f = (d: Date) => PHT.format(d)\n`
    expect(apply('components/x.tsx', src).text).toBe(`// the formatter\n${IMP}\n\nexport const f = (d: Date) => formatPhtDateTime(d, 'medium')\n`)
  })
  it('2d. an Intl formatter sharing its line cannot be deleted — refused loudly', () => {
    const src = `const PHT = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short', ${M} }); export const k = 1\nexport const f = (d: Date) => PHT.format(d)\n`
    const { entries, errors } = manifestEntries('a.ts', src)
    expect(errors).toEqual([])
    expect(() => applyToSource('a.ts', src, entries)).toThrow(/Intl formatter shares its line/)
  })

  it('3. keeps a const that a type-position reference still names', () => {
    const src = `${FMT_DECL}\nexport type K = keyof typeof FMT\nexport const s = d.toLocaleString('en-PH', FMT)\n`
    expect(apply('a.ts', src).text).toBe(`${IMP}\n\n${FMT_DECL}\nexport type K = keyof typeof FMT\nexport const s = formatPhtDateTime(d, 'monthDay')\n`)
  })
  it('3b. a const that is re-exported by name never reaches deletion — the scanner refuses it at manifest time', () => {
    const { errors } = manifestEntries('a.ts', `${FMT_DECL}\nexport { FMT }\nexport const s = d.toLocaleString('en-PH', FMT)\n`)
    expect(errors[0]).toMatch(/^a\.ts:3:\d+ toLocaleString: unverifiable options/)
  })
  it('3c. an Intl formatter const also named in a type position is refused at manifest time', () => {
    const { errors } = manifestEntries('a.ts', `const PHT = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short', ${M} })\nexport type T = typeof PHT\nexport const f = (d: Date) => PHT.format(d)\n`)
    expect(errors[0]).toMatch(/Intl formatter/)
  })

  it('4. a removed const that is the first statement (leading comment, no imports) does not collide with the import', () => {
    const src = `// header\n${FMT_DECL}\nexport const s = d.toLocaleString('en-PH', FMT)\n`
    expect(apply('a.ts', src).text).toBe(`// header\n${IMP}\n\nexport const s = formatPhtDateTime(d, 'monthDay')\n`)
  })
  it('5. ./pht-datetime only for files directly in lib/datetime', () => {
    const src = `export const s = (d: Date) => d.toLocaleString('en-PH', { ${M} })\n`
    expect(apply('lib/datetime/sub/x.ts', src).text).toContain(`from '@/lib/datetime/pht-datetime'`)
    expect(apply('lib/datetime/x.ts', src).text).toContain(`from './pht-datetime'`)
    expect(apply('app/lib/datetime/x.ts', src).text).toContain(`from '@/lib/datetime/pht-datetime'`)
  })
})

describe('mergeBSource (PR B §6.1 --merge-b)', () => {
  it('renames only the retired preset literal of formatPhtDateTime calls (the first), leaves the rest alone', () => {
    const src = `x(formatPhtDateTime(d, 'mediumPaddedDay'), formatPhtDateTime(d, 'medium'))`
    const r = mergeBSource('a.ts', src)
    expect(r.changed).toBe(1)
    expect(r.text).toBe(`x(formatPhtDateTime(d, 'medium'), formatPhtDateTime(d, 'medium'))`)
  })
  it('maps each retired name, keeps options, ignores other calls and strings, and is idempotent', () => {
    const src = [
      `formatPhtDateTime(a, 'mediumPadded', { hour12: false })`, `formatPhtDateTime(a, 'mediumPaddedSeconds')`,
      `formatPhtDateTime(a, 'mediumPaddedDayZone')`, `formatPhtDateTime(a, 'monthDayPadded', { fallback: '' })`,
      `formatPhtDateTime(a, 'weekdayMediumPadded', { timeZone: 'UTC' })`, `other(a, 'mediumPadded')`, `const s = 'mediumPadded'`,
    ].join('\n')
    const once = mergeBSource('a.tsx', src)
    expect(once.changed).toBe(5)
    expect(once.text).toBe([
      `formatPhtDateTime(a, 'medium', { hour12: false })`, `formatPhtDateTime(a, 'mediumSeconds')`,
      `formatPhtDateTime(a, 'mediumZone')`, `formatPhtDateTime(a, 'monthDay', { fallback: '' })`,
      `formatPhtDateTime(a, 'weekdayMedium', { timeZone: 'UTC' })`, `other(a, 'mediumPadded')`, `const s = 'mediumPadded'`,
    ].join('\n'))
    expect(mergeBSource('a.tsx', once.text)).toEqual({ text: once.text, changed: 0 })
  })
})

// ── PR C: --jsx-c (formatPhtDateTime(...) child of an element → <PhtDateTime />) ──
const IMPH = `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\n`
const PHTLINE = `import { PhtDateTime } from '@/components/datetime/PhtDateTime'\n`
const conv = (file: string, src: string) => { const r = jsxSites(file, src); return { ...r, out: rewriteJsx(file, src, r.sites) } }

describe('--jsx-c', () => {
  it('rewrites an only-child call, maps options to props, swaps the import', () => {
    const { out } = conv('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <td className="flex">{formatPhtDateTime(r.at, 'medium', { hour12: false, fallback: '' })}</td>\n`)
    expect(out).toBe(`${PHTLINE}export const R = ({ r }: any) => <td className="flex"><PhtDateTime value={r.at} preset="medium" hour12={false} fallback={''} /></td>\n`)
  })
  it('rewrites inline text in a non-flex parent and keeps the helper import when still used', () => {
    const { out } = conv('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <p className="text-sm">Updated {formatPhtDateTime(r.at, 'monthDay')}<span title={formatPhtDateTime(r.at, 'long')} /></p>\n`)
    expect(out).toContain(`Updated <PhtDateTime value={r.at} preset="monthDay" />`)
    expect(out).toContain(`title={formatPhtDateTime(r.at, 'long')}`)
    expect(out).toContain(`import { formatPhtDateTime }`)
    expect(out).toContain(PHTLINE)
  })
  it('keeps a flex parent with sibling text', () => {
    const { sites, kept } = jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <div className="flex gap-2">Updated {formatPhtDateTime(r.at, 'medium')}</div>\n`)
    expect(sites).toEqual([])
    expect(kept[0].reason).toMatch(/flex|grid/)
    // variant-prefixed and grid tokens count too
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <div className="md:grid">at {formatPhtDateTime(r.at, 'medium')}</div>\n`).sites).toEqual([])
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <div className="inline-flex">at {formatPhtDateTime(r.at, 'medium')}</div>\n`).sites).toEqual([])
  })
  it('keeps a parent with an inline style and sibling content (display:flex is invisible to the className check)', () => {
    const { sites, kept } = jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <p style={{ display: 'flex' }}>at {formatPhtDateTime(r.at, 'medium')}</p>\n`)
    expect(sites).toEqual([])
    expect(kept[0].reason).toBe('inline style with sibling content')
    // an only child is safe whatever the style says
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <p style={{ display: 'flex' }}>{formatPhtDateTime(r.at, 'medium')}</p>\n`).sites).toHaveLength(1)
  })
  it('keeps a parent whose class lays children out as boxes in any spelling (!flex, variant+!, arbitrary variant, line-clamp, [display:…])', () => {
    for (const cls of ['!flex', 'md:!grid', '[@media(min-width:40rem)]:flex', '[&>*]:grid', 'group-hover/x:flex', 'line-clamp-2', 'contents', '[display:flex]', 'flex!']) {
      expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <p className="${cls} text-sm">at {formatPhtDateTime(r.at, 'medium')}</p>\n`).sites, cls).toEqual([])
    }
    // plain inline-flow classes with look-alike names are NOT layout
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <p className="flex-none text-sm grid-cols-2 tabular-nums">at {formatPhtDateTime(r.at, 'medium')}</p>\n`).sites).toHaveLength(1)
  })
  it('keeps a parent with spread attributes and sibling content (the spread can carry className/style); an only child is rewritten', () => {
    const r = jsxSites('app/a.tsx', `${IMPH}export const R = ({ r, rest }: any) => <p {...rest}>at {formatPhtDateTime(r.at, 'medium')}</p>\n`)
    expect(r.sites).toEqual([])
    expect(r.kept[0].reason).toBe('spread attributes with sibling content')
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r, rest }: any) => <p {...rest}>{formatPhtDateTime(r.at, 'medium')}</p>\n`).sites).toHaveLength(1)
  })
  it('keeps a fragment child and a zero-argument call', () => {
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <>{formatPhtDateTime(r.at, 'medium')}</>\n`).sites).toEqual([])
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = () => <td>{formatPhtDateTime()}</td>\n`).sites).toEqual([])
  })
  it('keeps a dynamic className with siblings, text-only parents, PDF files and non-literal options', () => {
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r, c }: any) => <p className={c}>at {formatPhtDateTime(r.at, 'medium')}</p>\n`).sites).toEqual([])
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <option>{formatPhtDateTime(r.at, 'medium')}</option>\n`).sites).toEqual([])
    expect(jsxSites('lib/x/Pdf.tsx', `import { Text } from '@react-pdf/renderer'\n${IMPH}export const R = ({ r }: any) => <div>{formatPhtDateTime(r.at, 'medium')}</div>\n`).sites).toEqual([])
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r, o }: any) => <td>{formatPhtDateTime(r.at, 'medium', o)}</td>\n`).sites).toEqual([])
  })
  it('component children (non-intrinsic parent) are kept', () => {
    expect(jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <Badge>{formatPhtDateTime(r.at, 'medium')}</Badge>\n`).sites).toEqual([])
  })
  it('a parent that is already a <time> is kept (no nested <time>)', () => {
    const r = jsxSites('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <time className="x">{formatPhtDateTime(r.at, 'numeric')}</time>\n`)
    expect(r.sites).toEqual([])
    expect(r.kept[0].reason).toMatch(/already a <time>/)
  })
  it('keeps a semicolon-style file semicoloned', () => {
    const { out } = conv('app/a.tsx', `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime';\nexport const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>;\n`)
    expect(out.startsWith(`${PHTLINE.trim()};\n`)).toBe(true)
  })
  it('is idempotent', () => {
    const { out } = conv('app/a.tsx', `${IMPH}export const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>\n`)
    expect(jsxSites('app/a.tsx', out).sites).toEqual([])
    expect(rewriteJsx('app/a.tsx', out, [])).toBe(out)
  })
  it('import hygiene: a multi-name import drops formatPhtDateTime once unused and keeps the other names', () => {
    const src = `import { formatPhtDateTime, type PhtDateTimePreset } from '@/lib/datetime/pht-datetime'\nexport const P: PhtDateTimePreset = 'medium'\nexport const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>\nexport const S = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'long')}</td>\n`
    const { out } = conv('app/a.tsx', src)
    expect(out).toContain(`import { type PhtDateTimePreset } from '@/lib/datetime/pht-datetime'`)
    expect(out).not.toMatch(/import \{[^}]*formatPhtDateTime/)
    expect(out.match(/import \{ PhtDateTime \}/g)).toHaveLength(1)
  })
  it('import hygiene: a kept call keeps the helper import (multi-name) and the new import is still added once', () => {
    const src = `import { formatPhtDateTime, type PhtDateTimePreset } from '@/lib/datetime/pht-datetime'\nexport const P: PhtDateTimePreset = 'medium'\nexport const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>\nexport const K = ({ r }: any) => <td title={formatPhtDateTime(r.at, P)} />\n`
    const { out } = conv('app/a.tsx', src)
    expect(out).toContain(`import { formatPhtDateTime, type PhtDateTimePreset } from '@/lib/datetime/pht-datetime'`)
    expect(out.match(/import \{ PhtDateTime \}/g)).toHaveLength(1)
  })
  it('import hygiene: a file that already imports PhtDateTime does not import it twice; a multi-name import with only formatPhtDateTime used goes away entirely', () => {
    const src = `${PHTLINE}${IMPH}export const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>\n`
    const { out } = conv('app/a.tsx', src)
    expect(out.match(/PhtDateTime \}/g)).toHaveLength(1)
    expect(out).not.toContain('pht-datetime')
    const multi = conv('app/a.tsx', `import { formatPhtDateTime, PHT_ZONE } from '@/lib/datetime/pht-datetime'\nexport const z = PHT_ZONE\nexport const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>\n`).out
    expect(multi).toContain(`import { PHT_ZONE } from '@/lib/datetime/pht-datetime'`)
    expect(multi.match(/import \{ PhtDateTime \}/g)).toHaveLength(1)
  })
})

describe('PR D parent resolution', () => {
  const UIR = 'app/dashboard/reports/securityassistant/uir/UirViewSheet.tsx'
  const head = `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\n`
  it('converts under an IMPORTED registered wrapper (TableCell / CardField), merging the caller class prop', () => {
    const t = head + `import { TableCell } from '@/components/ui/table'\nimport { CardField } from '@/components/cards/CardFields'\n` +
      `export const A = ({r}) => <><TableCell className="text-xs">{formatPhtDateTime(r.a, 'medium')}</TableCell>` +
      `<CardField label="x" valueClassName="tabular-nums">{formatPhtDateTime(r.b, 'medium')}</CardField></>`
    const r = jsxSites('components/x/A.tsx', t)
    expect(r.kept).toEqual([])
    expect(r.sites.map((s: { valueText: string }) => s.valueText)).toEqual(['r.a', 'r.b'])
  })
  it('keeps an aliased import of a DIFFERENT module with the same name', () => {
    const t = head + `import { TableCell } from '@/components/other/table'\nexport const A = ({r}) => <TableCell>{formatPhtDateTime(r.a, 'medium')}</TableCell>`
    expect(jsxSites('components/x/A.tsx', t).kept.map((k: { reason: string }) => k.reason)).toEqual(['parent <TableCell> is a component'])
  })
  it('resolves a registered FILE-LOCAL wrapper only in its own file (FieldRow)', () => {
    const t = head + `function FieldRow({ label, children }) { return <div>{children}</div> }\n` +
      `export const A = ({r}) => <FieldRow label="When">{formatPhtDateTime(r.a, 'medium')}</FieldRow>`
    expect(jsxSites(UIR, t).sites).toHaveLength(1)
    expect(jsxSites('components/guard-requests/forms/RequestSwapDayOffForm.tsx', t).kept.map((k: { reason: string }) => k.reason)).toEqual(['parent <FieldRow> is a component'])
  })
  it('a registered local name that is IMPORTED in that file (not the local function) stays kept', () => {
    const t = head + `import { FieldRow } from './elsewhere'\nexport const A = ({r}) => <FieldRow label="x">{formatPhtDateTime(r.a, 'medium')}</FieldRow>`
    expect(jsxSites(UIR, t).kept).toHaveLength(1)
  })
  it('caller class prop that is dynamic + sibling content → kept; caller style + siblings → kept', () => {
    const t = head + `import { TableCell } from '@/components/ui/table'\n` +
      `export const A = ({r,c}) => <><TableCell className={c}>at {formatPhtDateTime(r.a, 'medium')}</TableCell>` +
      `<TableCell style={{}}>at {formatPhtDateTime(r.b, 'medium')}</TableCell></>`
    expect(jsxSites('components/x/A.tsx', t).kept.map((k: { reason: string }) => k.reason)).toEqual(['dynamic className with sibling content', 'inline style with sibling content'])
  })
  it('caller flex class on a wrapper + siblings → kept', () => {
    const t = head + `import { TableCell } from '@/components/ui/table'\nexport const A = ({r}) => <TableCell className="flex gap-1">at {formatPhtDateTime(r.a, 'medium')}</TableCell>`
    expect(jsxSites('components/x/A.tsx', t).kept.map((k: { reason: string }) => k.reason)).toEqual(['flex/grid parent with sibling content'])
  })
  it('a registered import under an ALIAS resolves (import { TableCell as Cell })', () => {
    const t = head + `import { TableCell as Cell } from '@/components/ui/table'\nexport const A = ({r}) => <Cell>{formatPhtDateTime(r.a, 'medium')}</Cell>`
    expect(jsxSites('components/x/A.tsx', t).sites).toHaveLength(1)
  })
  it('a parameter, local const or nested function SHADOWING a registered name stays kept (lexical binding)', () => {
    const imp = head + `import { TableCell } from '@/components/ui/table'\n`
    const param = imp + `export const A = ({ r, TableCell }) => <TableCell>{formatPhtDateTime(r.a, 'medium')}</TableCell>`
    const local = imp + `export function B({ r, X }) { const TableCell = X; return <TableCell>{formatPhtDateTime(r.a, 'medium')}</TableCell> }`
    const nested = head + `function FieldRow({ children }) { return <div>{children}</div> }\n` +
      `export function C({ r }) { function FieldRow({ children }) { return <span className="flex">{children}</span> } return <FieldRow>{formatPhtDateTime(r.a, 'medium')}</FieldRow> }`
    expect(jsxSites('components/x/A.tsx', param).kept.map((k: { reason: string }) => k.reason)).toEqual(['parent <TableCell> is a component'])
    expect(jsxSites('components/x/A.tsx', local).kept.map((k: { reason: string }) => k.reason)).toEqual(['parent <TableCell> is a component'])
    expect(jsxSites(UIR, nested).kept.map((k: { reason: string }) => k.reason)).toEqual(['parent <FieldRow> is a component'])
  })
  it('a lowercase-rooted MEMBER tag is never an intrinsic element: <ui.TableCell>, <motion.td>, <ui.Foo.Bar> stay kept as a component', () => {
    for (const tag of ['ui.TableCell', 'motion.td', 'ui.Foo.Bar']) {
      const t = head + `import * as ui from '@/components/ui/table'\nexport const A = ({r}) => <${tag}>{formatPhtDateTime(r.a, 'medium')}</${tag}>`
      const r = jsxSites('components/x/A.tsx', t)
      expect(r.sites, tag).toEqual([])
      expect(r.kept.map((k: { reason: string }) => k.reason), tag).toEqual([`parent <${tag}> is a component`])
    }
  })
  it('a real lowercase INTRINSIC element still converts (the helper only rejects member tags)', () => {
    const t = head + `export const A = ({r}) => <td className="x">{formatPhtDateTime(r.a, 'medium')}</td>`
    expect(jsxSites('components/x/A.tsx', t).sites).toHaveLength(1)
  })
  it('a registered name with NO binding at all (neither import nor local function) stays kept', () => {
    const t = head + `export const A = ({r}) => <FieldRow label="x">{formatPhtDateTime(r.a, 'medium')}</FieldRow>`
    expect(jsxSites(UIR, t).kept).toHaveLength(1)
  })
  it('a fragment written DIRECTLY inside an element (or nested fragments) resolves to that element', () => {
    const t = head + `export const A = ({r}) => <div className="text-xs">x <><>{formatPhtDateTime(r.a, 'medium')}</></></div>`
    expect(jsxSites('components/x/A.tsx', t).sites).toHaveLength(1)
  })
  it('a fragment is transparent: resolves through &&, ternary and parentheses to the enclosing element', () => {
    const t = head + `export const A = ({r}) => <div className="text-xs">Filed {r.x && <> · {formatPhtDateTime(r.a, 'medium')}</>}` +
      `{r.y ? (<>Last {formatPhtDateTime(r.b, 'medium')}</>) : 'never'}</div>`
    const r = jsxSites('components/x/A.tsx', t)
    expect(r.kept).toEqual([])
    expect(r.sites).toHaveLength(2)
  })
  it('a fragment under a flex element with sibling content is kept', () => {
    const t = head + `export const A = ({r}) => <div className="flex">{r.x && <> · {formatPhtDateTime(r.a, 'medium')}</>}</div>`
    expect(jsxSites('components/x/A.tsx', t).kept.map((k: { reason: string }) => k.reason)).toEqual(['flex/grid parent with sibling content'])
  })
  it('a fragment returned from .map / a return statement (no JSX element above it) is kept', () => {
    const t = head + `export const A = ({rs}) => rs.map((r) => <>{formatPhtDateTime(r.a, 'medium')}</>)\n` +
      `export function B({r}) { return <>{formatPhtDateTime(r.a, 'medium')}</> }`
    expect(jsxSites('components/x/A.tsx', t).kept.map((k: { reason: string }) => k.reason)).toEqual(['fragment is not inside a JSX element', 'fragment is not inside a JSX element'])
  })
  it('a fragment whose enclosing element is a registered wrapper resolves through both', () => {
    const t = head + `import { TableCell } from '@/components/ui/table'\nexport const A = ({r}) => <TableCell>{r.x && <>at {formatPhtDateTime(r.a, 'medium')}</>}</TableCell>`
    expect(jsxSites('components/x/A.tsx', t).sites).toHaveLength(1)
  })
  it('line-clamp-[3] counts as layout; flow-root and table-cell deliberately do not (block containers, inline children)', () => {
    const mk = (c: string) => head + `export const A = ({r}) => <p className="${c}">at {formatPhtDateTime(r.a, 'medium')}</p>`
    expect(jsxSites('components/x/A.tsx', mk('line-clamp-[3]')).kept).toHaveLength(1)
    expect(jsxSites('components/x/A.tsx', mk('md:!line-clamp-[12]')).kept).toHaveLength(1)
    expect(jsxSites('components/x/A.tsx', mk('flow-root')).sites).toHaveLength(1)
    expect(jsxSites('components/x/A.tsx', mk('table-cell')).sites).toHaveLength(1)
  })
  it('every PASS_THROUGH entry is still true of the component source (pin)', () => {
    for (const [mod, names] of Object.entries(PASS_THROUGH.imports)) for (const [name, e] of Object.entries(names as Record<string, { source: string; pin: string }>)) {
      expect(readFileSync(e.source, 'utf8'), `${mod}#${name} changed — re-review the wrapper, then update its registry entry`).toContain(e.pin)
    }
    for (const [file, names] of Object.entries(PASS_THROUGH.locals)) for (const [name, e] of Object.entries(names as Record<string, { pin: string }>)) {
      expect(readFileSync(file, 'utf8'), `${file}#${name} changed — re-review the wrapper, then update its registry entry`).toContain(e.pin)
    }
  })
})

describe('--jsx-c-manifest (frozen record guard)', () => {
  const SRC = `${IMPH}export const R = ({ r }: any) => <td>{formatPhtDateTime(r.at, 'medium')}</td>\n`
  const run = (write: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'jsx-manifest-'))
    const trackedPath = join(dir, 'tracked.json')
    writeFileSync(trackedPath, 'FROZEN\n')
    const r = writeJsxManifest({ files: ['app/a.tsx'], readText: () => SRC, base: 'abc', write, trackedPath, scratchDir: dir })
    return { r, trackedPath, dir }
  }
  it('without --write leaves the tracked manifest alone and writes a scratch copy elsewhere', () => {
    const { r, trackedPath } = run(false)
    expect(readFileSync(trackedPath, 'utf8')).toBe('FROZEN\n')
    expect(r.path).not.toBe(trackedPath)
    expect(r.tracked).toBe(false)
    expect(JSON.parse(readFileSync(r.path, 'utf8')).count).toBe(1)
  })
  it('with --write replaces the tracked manifest', () => {
    const { r, trackedPath } = run(true)
    expect(r.path).toBe(trackedPath)
    expect(JSON.parse(readFileSync(trackedPath, 'utf8')).count).toBe(1)
  })
  it('a batch with its own trackedPath leaves the PR C record byte-identical', () => {
    const before = readFileSync(JSX_MANIFEST_PATH)
    const { r, trackedPath } = run(true)
    expect(r.path).toBe(trackedPath)
    expect(trackedPath).not.toBe(JSX_MANIFEST_PATH)
    expect(readFileSync(JSX_MANIFEST_PATH).equals(before)).toBe(true)
  })
  it('--manifest=<path> selects the manifest; default is the PR C record', () => {
    expect(parseManifestFlag(['--jsx-c'])).toBe(JSX_MANIFEST_PATH)
    expect(parseManifestFlag(['--jsx-c', '--manifest=scripts/codemods/datetime-jsx-d.manifest.json'])).toBe('scripts/codemods/datetime-jsx-d.manifest.json')
    expect(() => parseManifestFlag(['--jsx-c', '--manifest='])).toThrow(/empty/)
  })
})

describe('--jsx-c-verify matcher (phtElements + matchJsxSites)', () => {
  const IMPH_EL = `import { PhtDateTime } from '@/components/datetime/PhtDateTime'\n`
  const SRC = `${IMPH}export const R = ({ r }: any) => (
  <div>
    <td>{formatPhtDateTime(r.at, 'medium', { hour12: false, fallback: '' })}</td>
    <td>{formatPhtDateTime(r.created, 'long')}</td>
    <td>{formatPhtDateTime(r.created, 'long')}</td>
  </div>
)\n`
  const manifest = jsxSites('app/a.tsx', SRC).sites.map(({ id, valueText, preset, opts }) => ({ id, valueText, preset, opts }))
  const applied = rewriteJsx('app/a.tsx', SRC, jsxSites('app/a.tsx', SRC).sites)
  const check = (text: string) => matchJsxSites(manifest, phtElements('app/a.tsx', text))
  it('(a) the freshly applied file matches every site', () => {
    expect(manifest).toHaveLength(3)
    expect(check(applied).missing).toEqual([])
  })
  it('(b) a flipped hour12 is missing', () => {
    const r = check(applied.replace('hour12={false}', 'hour12={true}'))
    expect(r.missing).toEqual([manifest[0].id])
    expect(r.unmatched).toHaveLength(1)
  })
  it('(c) a changed or removed fallback is missing', () => {
    expect(check(applied.replace("fallback={''}", "fallback={'—'}")).missing).toEqual([manifest[0].id])
    expect(check(applied.replace(" fallback={''}", '')).missing).toEqual([manifest[0].id])
  })
  it('(d) one of two identical elements removed is exactly one missing', () => {
    const line = `    <td><PhtDateTime value={r.created} preset="long" /></td>\n`
    expect(applied).toContain(line + line)
    const r = check(applied.replace(line + line, line))
    expect(r.missing).toHaveLength(1)
    expect(r.missing[0]).toBe(manifest[2].id)
  })
  it('(e) an added timeZone is missing', () => {
    expect(check(applied.replace('preset="long" /></td>', 'preset="long" timeZone="UTC" /></td>')).missing).toHaveLength(1)
  })
  it('a changed value or preset is missing, and an unrelated extra element is not a match', () => {
    expect(check(applied.replace('value={r.at}', 'value={r.other}')).missing).toEqual([manifest[0].id])
    expect(check(applied.replace('preset="medium"', 'preset="short"')).missing).toEqual([manifest[0].id])
    expect(check(applied + `export const X = () => <PhtDateTime value={y} preset="long" />\n`).missing).toEqual([])
  })
  it('spread attributes and unknown or duplicate props never match (before, between, after; sticky)', () => {
    const el = '<PhtDateTime value={r.created} preset="long" />'
    expect(applied).toContain(el)
    const variants: Record<string, string> = {
      'spread before the props': '<PhtDateTime {...{ timeZone: "UTC" }} value={r.created} preset="long" />',
      'spread between the props': '<PhtDateTime value={r.created} {...{ timeZone: "UTC" }} preset="long" />',
      'spread after the props': '<PhtDateTime value={r.created} preset="long" {...rest} />',
      'unknown prop': '<PhtDateTime value={r.created} preset="long" data-x="1" />',
      'duplicate hour12': '<PhtDateTime value={r.created} preset="long" hour12={true} hour12={false} />',
      'non-literal preset': '<PhtDateTime value={r.created} preset={p} />',
    }
    for (const [name, repl] of Object.entries(variants)) {
      const r = check(applied.replace(el + '</td>\n    <td>' + el, repl + '</td>\n    <td>' + el))
      expect(r.missing, name).toHaveLength(1)
      expect(r.unmatched.some((u: any) => u.unsupported), name).toBe(true)
    }
    // the tag must be bound to the component (E3b: resolved by import binding, not by name)
    expect(phtElements('app/a.tsx', `${IMPH_EL}const x = <PhtDateTime {...a} value={v} preset="long" />`)[0].unsupported).toBe('spread attribute')
  })
  it('className alone is still a match', () => {
    expect(check(applied.replace('preset="long" /></td>', 'preset="long" className="c" /></td>')).missing).toEqual([])
  })
  it('value whitespace is normalised; className does not matter', () => {
    expect(check(applied.replace('value={r.at}', 'value={\n r.at\n }').replace('preset="medium"', 'preset="medium" className="x"')).missing).toEqual([])
  })
})
