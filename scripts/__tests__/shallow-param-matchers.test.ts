import { describe, it, expect } from 'vitest'
import { writeParamsCalls, matchParen, judgeFile, stringConsts, constsFor } from '../lib/shallow-param-matchers.mjs'

// Table-driven, per this repo's guard convention: each family carries a CONTROL (the
// ordinary spelling IS seen), so a matcher that stops matching cannot pass by
// returning nothing.

describe('matchParen', () => {
  it('finds the closing paren across nesting', () => {
    const s = 'writeParams((q) => { f(1, g(2)) }, { push: true })'
    expect(matchParen(s, s.indexOf('('))).toBe(s.length - 1)
  })

  it('is not fooled by a paren inside a string literal', () => {
    const s = "writeParams((q) => q.set('a', ')'), { push: true })"
    expect(matchParen(s, s.indexOf('('))).toBe(s.length - 1)
  })

  it('returns -1 when unbalanced', () => {
    expect(matchParen('writeParams((q) => {', 'writeParams'.length)).toBe(-1)
  })
})

describe('writeParamsCalls', () => {
  it('CONTROL: reads keys and the shallow flag off a real call', () => {
    const src = `
      const setView = useCallback((v) => {
        setViewState(v)
        writeParams((q) => { const enc = serializeView(v); if (enc) q.set('view', enc); else q.delete('view') }, { push: true, shallow: true })
      }, [writeParams])
    `
    const calls = writeParamsCalls(src)
    expect(calls).toHaveLength(1)
    expect(calls[0].keys).toEqual(['view'])
    expect(calls[0].shallow).toBe(true)
    expect(calls[0].unresolved).toBeNull()
  })

  it('a navigating call has shallow=false', () => {
    const calls = writeParamsCalls(`writeParams((q) => q.set('view', 'x'), { push: true })`)
    expect(calls[0].shallow).toBe(false)
    expect(calls[0].keys).toEqual(['view'])
  })

  it('reports a dynamic key as unresolved rather than judging it', () => {
    // The `load()` shape: re-serialise a whole params object. Its keys are not
    // literals, so neither direction can be proven — silently skipping this is the
    // fail-open, so it must be REPORTED.
    const calls = writeParamsCalls(`writeParams((q) => { sp.forEach((v, k) => q.set(k, v)) })`)
    expect(calls[0].unresolved).toBe('dynamic-key')
  })

  it('a mixed call (one literal, one dynamic) is still unresolved', () => {
    const calls = writeParamsCalls(`writeParams((q) => { q.set('view', 'a'); sp.forEach((v, k) => q.set(k, v)) })`)
    expect(calls[0].unresolved).toBe('dynamic-key')
  })

  it('ignores a writeParams written inside a comment', () => {
    // scrubComments blanks it; without that, prose about the guard would be scanned
    // as code — the "does this LOOK like code" family of bug.
    const src = `
      // writeParams((q) => q.set('ghost', '1'), { push: true })
      writeParams((q) => q.set('real', '1'), { push: true, shallow: true })
    `
    const calls = writeParamsCalls(src)
    expect(calls).toHaveLength(1)
    expect(calls[0].keys).toEqual(['real'])
  })

  it('finds every call, not just the first', () => {
    const src = `
      writeParams((q) => q.set('a', '1'))
      writeParams((q) => q.set('b', '2'), { shallow: true })
      writeParams((q) => q.delete('c'))
    `
    expect(writeParamsCalls(src).map((c) => c.keys.flat())).toEqual([['a'], ['b'], ['c']])
  })
})

// The two live routes are the derivation control; the cases below only need judgeFile's
// decision table, so they point at a real route and use its real key set.
const statsRoute = `${process.cwd()}/app/dashboard/reports/securityassistant/uir/stats`

describe('string constants as keys', () => {
  const repoRoot = process.cwd()

  it('CONTROL: reads a module-level const, exported or not, typed or not', () => {
    const c = stringConsts(`
      const LOCAL = 'a'
      export const EXPORTED = 'b'
      export const TYPED: Param = 'c'
      const notShouty = 'd'
      const NUMERIC = 3
    `)
    expect(c).toEqual({ LOCAL: 'a', EXPORTED: 'b', TYPED: 'c' })
  })

  it('follows a named import one level, so the owning module can name its own param', () => {
    // The live case: lib/uir-stats/period-bars.ts owns `split` and exports its name.
    const src = "import { PERIOD_MODE_PARAM } from '@/lib/uir-stats/period-bars'"
    expect(constsFor('app/x/Y.tsx', src, repoRoot).PERIOD_MODE_PARAM).toBe('split')
  })

  it('judges a write whose key is a resolved constant', () => {
    const src = [
      "import { PERIOD_MODE_PARAM } from '@/lib/uir-stats/period-bars'",
      "writeParams((q) => q.set(PERIOD_MODE_PARAM, m), { shallow: true })",
    ].join('\n')
    const calls = writeParamsCalls(src, constsFor('app/x/Y.tsx', src, repoRoot))
    expect(calls[0].keys).toEqual(['split'])
    expect(calls[0].unresolved).toBeNull()
  })

  it('still refuses to judge an identifier it cannot resolve', () => {
    // The fail-open this guard family exists to avoid: an unknown name must stay
    // UNRESOLVED, not be silently dropped and leave the call looking key-less.
    const calls = writeParamsCalls("writeParams((q) => q.set(SOME_OTHER_KEY, v), { shallow: true })", {})
    expect(calls[0].unresolved).toBe('dynamic-key')
    expect(calls[0].keys).toEqual([])
  })

  it('blocks through a constant exactly as it does through a literal', () => {
    // The whole point: naming the param through the module that owns it no longer costs
    // the guard its opinion. Both arms, so widening one direction cannot widen only one.
    const shallow = judgeFile({
      file: 'x.tsx',
      src: "const KEY = 'from'\nwriteParams((q) => q.set(KEY, '2026-01-01'), { shallow: true })",
      routeDir: statsRoute,
      repoRoot,
    })
    expect(shallow.findings.map((f) => f.kind)).toEqual(['must-navigate'])
    const navigating = judgeFile({
      file: 'x.tsx',
      src: "const KEY = 'view'\nwriteParams((q) => q.set(KEY, 'a'), { push: true })",
      routeDir: statsRoute,
      repoRoot,
    })
    expect(navigating.findings.map((f) => f.kind)).toEqual(['should-be-shallow'])
  })
})

describe('judgeFile', () => {
  const repoRoot = process.cwd()

  it('CONTROL: a shallow write of a client-only param is clean', () => {
    const r = judgeFile({
      file: 'x.tsx',
      src: `writeParams((q) => q.set('view', 'a'), { push: true, shallow: true })`,
      routeDir: statsRoute,
      repoRoot,
    })
    expect(r.findings).toEqual([])
  })

  it('flags a SHALLOW write of a param the server reads (the blocking direction)', () => {
    const r = judgeFile({
      file: 'x.tsx',
      src: `writeParams((q) => q.set('from', '2026-01-01'), { shallow: true })`,
      routeDir: statsRoute,
      repoRoot,
    })
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0].kind).toBe('must-navigate')
    expect(r.findings[0].keys).toEqual(['from'])
  })

  it('flags a NAVIGATING write of a client-only param (the advisory direction)', () => {
    const r = judgeFile({
      file: 'x.tsx',
      src: `writeParams((q) => q.set('view', 'a'), { push: true })`,
      routeDir: statsRoute,
      repoRoot,
    })
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0].kind).toBe('should-be-shallow')
  })

  it('a navigating write of a server-read param — the ordinary correct case — is clean', () => {
    const r = judgeFile({
      file: 'x.tsx',
      src: `writeParams((q) => q.set('from', '2026-01-01'))`,
      routeDir: statsRoute,
      repoRoot,
    })
    expect(r.findings).toEqual([])
  })

  it('a shallow write touching BOTH a server-read and a client-only param still blocks', () => {
    const r = judgeFile({
      file: 'x.tsx',
      src: `writeParams((q) => { q.set('view', 'a'); q.set('from', 'b') }, { shallow: true })`,
      routeDir: statsRoute,
      repoRoot,
    })
    expect(r.findings.map((f) => f.kind)).toEqual(['must-navigate'])
  })

  it('reports, rather than judges, a file with no page.tsx above it', () => {
    const r = judgeFile({
      file: 'components/shared/Thing.tsx',
      src: `writeParams((q) => q.set('view', 'a'), { push: true })`,
      routeDir: null,
      repoRoot,
    })
    expect(r.findings).toEqual([])
    expect(r.unresolved).toHaveLength(1)
    expect(r.unresolved[0].why).toMatch(/no page\.tsx/)
  })
})
