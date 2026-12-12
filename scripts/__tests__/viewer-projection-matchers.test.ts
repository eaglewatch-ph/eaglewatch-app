import { describe, it, expect } from 'vitest'
import { scrub, importsFrom, callSites, launderingCasts, lineOf } from '../lib/viewer-projection-matchers.mjs'

// Every family below is run three ways, the discipline the view-invoker matcher
// table settled on:
//   CONTROL  — the ordinary spelling IS seen. Without it a zero result proves
//              nothing: a matcher that matches nothing reports a clean run.
//   HIDDEN   — the same token in a position where it is NOT code (a comment, a
//              string) must not count.
//   TRAILING — a real violation AFTER the hidden one is still caught, so the
//              scrubber cannot swallow the rest of the file.

const QUERY = '@/lib/ci-stats/query'
const PROJ = '@/lib/ci-stats/viewer-projection'

describe('scrub', () => {
  it('preserves offsets and line numbers', () => {
    const src = `const a = 1 // note\nconst b = 'x'\n`
    const out = scrub(src)
    expect(out.length).toBe(src.length)
    expect(out.split('\n').length).toBe(src.split('\n').length)
    expect(out.startsWith('const a = 1 ')).toBe(true)
  })
  it('blanks block comments and string bodies but keeps the quotes', () => {
    expect(scrub(`/* as CiStatsResult */`).trim()).toBe('')
    const src = `const s = 'as CiStatsResult'`
    expect(scrub(src)).toBe(`const s = '${' '.repeat('as CiStatsResult'.length)}'`)
    expect(scrub(src).length).toBe(src.length)
  })
  it('lineOf reports 1-indexed lines', () => {
    expect(lineOf('a\nb\nc', 4)).toBe(3)
  })
})

describe('importsFrom', () => {
  it('CONTROL — sees a named import, a bare import and a dynamic one', () => {
    expect(importsFrom(`import { fetchCiStats } from '${QUERY}'`, QUERY)).toBe(true)
    expect(importsFrom(`import '${QUERY}'`, QUERY)).toBe(true)
    expect(importsFrom(`const m = await import('${QUERY}')`, QUERY)).toBe(true)
    expect(importsFrom(`import {\n  projectCiStatsForViewer,\n} from '${PROJ}'`, PROJ)).toBe(true)
  })
  it('HIDDEN — a commented-out import does not count', () => {
    expect(importsFrom(`// import { fetchCiStats } from '${QUERY}'`, QUERY)).toBe(false)
    expect(importsFrom(`/*\nimport { x } from '${PROJ}'\n*/`, PROJ)).toBe(false)
  })
  it('TRAILING — a real import after a commented one is still seen', () => {
    const src = `// import { x } from '${PROJ}'\nimport { y } from '${PROJ}'\n`
    expect(importsFrom(src, PROJ)).toBe(true)
  })
  it('does not match a DIFFERENT module whose path merely contains this one', () => {
    // The projection module must not be satisfied by an unrelated neighbour.
    expect(importsFrom(`import { x } from '${QUERY}-helpers'`, QUERY)).toBe(false)
  })
})

describe('callSites', () => {
  const FETCHES = ['fetchCiStats', 'fetchCiStatsKeys', 'fetchCiStatsRowsPage', 'iterateCiStatsRows']

  it('CONTROL — counts each call once and reports its line', () => {
    const src = `const a = await fetchCiStatsKeys(sb, x)\nconst b = fetchCiStatsRowsPage(sb, y, null)\n`
    expect(callSites(src, FETCHES).map((c) => [c.name, c.line])).toEqual([['fetchCiStatsKeys', 1], ['fetchCiStatsRowsPage', 2]])
  })
  it('🚨 does NOT count fetchCiStatsNow as fetchCiStats — the prefix trap', () => {
    // A name in the list must match WHOLE, not as a prefix: `fetchCiStats` is a
    // real helper and `fetchCiStatsNow` is a different one, so a matcher that
    // conflated them would count one call as two and report a phantom shortfall.
    // (The guard's own config now lists BOTH — the board goes through an identity
    // projection, see lib/ci-stats/viewer-projection.ts — which is precisely why
    // the boundary between the two names has to hold. This list is the pre-change
    // one on purpose: it is the case where the distinction is load-bearing.)
    expect(callSites(`await fetchCiStatsNow(sb, x)`, FETCHES)).toEqual([])
  })
  it('counts fetchCiStatsNow when it IS listed — the other half of the same trap', () => {
    // The mirror control. Without this, the test above is equally satisfied by a
    // matcher that has gone blind to the name altogether.
    expect(callSites(`await fetchCiStatsNow(sb, x)`, [...FETCHES, 'fetchCiStatsNow'])).toEqual([{ name: 'fetchCiStatsNow', line: 1 }])
  })
  it('HIDDEN — a call named only in a comment or a string does not count', () => {
    expect(callSites(`// see fetchCiStatsKeys(sb, x)`, FETCHES)).toEqual([])
    expect(callSites(`const s = 'fetchCiStatsKeys(sb)'`, FETCHES)).toEqual([])
  })
  it('TRAILING — a real call after a commented one is still counted, on its own line', () => {
    const src = `// fetchCiStatsKeys(sb, x)\nconst a = await fetchCiStatsKeys(sb, x)\n`
    expect(callSites(src, FETCHES)).toEqual([{ name: 'fetchCiStatsKeys', line: 2 }])
  })
  it('counts the import line too — which is why the guard compares counts, not identities', () => {
    // Stated so the arithmetic is not mistaken for dataflow: an import of a
    // fetch helper is not a call, and `callSites` deliberately does not try to
    // tell them apart beyond the `(` it requires.
    expect(callSites(`import { fetchCiStats } from '${QUERY}'`, FETCHES)).toEqual([])
  })
})

describe('launderingCasts', () => {
  const RAW = ['CiStatsResult', 'CiStatsRow']

  it('CONTROL — sees a direct cast and a Partial<> cast', () => {
    expect(launderingCasts(`setResult(a.data.current as CiStatsResult)`, RAW).map((c) => c.type)).toEqual(['CiStatsResult'])
    expect(launderingCasts(`return data as Partial<CiStatsResult>`, RAW).map((c) => c.type)).toEqual(['CiStatsResult'])
    expect(launderingCasts(`const r = x as unknown as CiStatsRow`, RAW).map((c) => c.type)).toEqual(['CiStatsRow'])
  })
  it('does NOT flag a cast to the projected shape or the branded type', () => {
    // The whole point of the distinction: those types keep the redacted fields
    // optional, so they cannot re-assert that the data is present.
    expect(launderingCasts(`a.data.current as CiStatsForViewerShape`, RAW)).toEqual([])
    expect(launderingCasts(`rows as CiStatsRowForViewer[]`, RAW)).toEqual([])
  })
  it('does NOT flag a plain type ANNOTATION', () => {
    expect(launderingCasts(`const quiet: CiStatsResult = { ...FIXTURE }`, RAW)).toEqual([])
  })
  it('HIDDEN — the same cast inside a comment or a string does not count', () => {
    expect(launderingCasts(`// was: a.data.current as CiStatsResult`, RAW)).toEqual([])
    expect(launderingCasts(`const msg = 'do not write as CiStatsResult here'`, RAW)).toEqual([])
  })
  it('TRAILING — a real cast after a commented one is still caught, with its line', () => {
    const src = `// a as CiStatsResult\nconst b = x as CiStatsResult\n`
    expect(launderingCasts(src, RAW)).toEqual([{ type: 'CiStatsResult', line: 2 }])
  })
  it('does not match a longer identifier that merely starts with a raw type name', () => {
    expect(launderingCasts(`x as CiStatsResultSummary`, RAW)).toEqual([])
  })
})
