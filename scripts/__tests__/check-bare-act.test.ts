// Unit tests for scripts/check-bare-act.mjs — the guard behind `npm run lint:bare-act`
// (tests await `act`: a synchronous act nobody awaits can drop a state update).
//
// Pinned in BOTH directions: what the guard must flag, and what it must leave alone (an awaited or
// returned act, a local function that happens to be called `act`, the documented opt-out).

import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findBareActs,
  scanTree,
  selfTest,
  listTestFiles,
  floorErrors,
  isScanned,
  run,
  DIR_FLOORS,
  ACT_SITE_FLOOR,
} from '../check-bare-act.mjs'

type Hit = { line: number; col: number; kind: string; code: string }
const IMPORT = `import { act } from '@testing-library/react'\n`
const hits = (src: string, file = 'x.test.tsx') => (findBareActs(IMPORT + src, file) as { hits: Hit[] }).hits
const sites = (src: string) => (findBareActs(IMPORT + src, 'x.test.tsx') as { sites: number }).sites

describe('flags an act whose result is neither awaited nor returned', () => {
  it('a bare sync act statement', () => {
    const h = hits(`it('a', () => { act(() => { go() }) })`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('bare')
  })
  it('a bare async act statement', () => expect(hits(`it('a', async () => { act(async () => { go() }) })`)).toHaveLength(1))
  it('an expression-bodied callback', () => expect(hits(`it('a', () => { act(() => go()) })`)).toHaveLength(1))
  it('a result stored in a variable and never awaited here', () =>
    expect(hits(`it('a', async () => { const p = act(async () => { go() }) })`)).toHaveLength(1))
  it('void act(...) throws the promise away on purpose', () =>
    expect(hits(`it('a', () => { void act(async () => { go() }) })`)).toHaveLength(1))
  it('act inside expect(() => …) that is not awaited', () =>
    expect(hits(`it('a', () => { expect(() => { act(() => { go() }) }).not.toThrow() })`)).toHaveLength(1))
  it('a forEach arrow returns the promise to nobody', () =>
    expect(hits(`it('a', () => { xs.forEach((x) => act(() => { x() })) })`)).toHaveLength(1))
  it('a block-bodied forEach callback that returns the act still returns it to nobody', () =>
    expect(hits(`it('a', () => { [1].forEach(() => { return act(() => go()) }) })`)).toHaveLength(1))
  it('a block-bodied setTimeout callback, and a return nested in an if', () => {
    expect(hits(`it('a', () => { setTimeout(function () { return act(() => { go() }) }, 5) })`)).toHaveLength(1)
    expect(hits(`it('a', () => { xs.forEach((x) => { if (x) { return act(() => { go() }) } }) })`)).toHaveLength(1)
  })
  it('a setTimeout arrow returns the promise to nobody', () =>
    expect(hits(`it('a', () => { setTimeout(() => act(() => { go() }), 5) })`)).toHaveLength(1))
  it('expect(act(...)) without await', () =>
    expect(hits(`it('a', () => { expect(act(async () => { go() })).rejects.toThrow() })`)).toHaveLength(1))
  it('a namespace-qualified act: RTL.act(...)', () => {
    const src = `import * as RTL from '@testing-library/react'\nit('a', () => { RTL.act(() => { go() }) })`
    expect((findBareActs(src, 'x.test.tsx') as { hits: Hit[] }).hits).toHaveLength(1)
  })
  it('act imported from react, and under an alias', () => {
    const src = `import { act as rtlAct } from 'react'\nit('a', () => { rtlAct(() => { go() }) })`
    expect((findBareActs(src, 'x.test.tsx') as { hits: Hit[] }).hits).toEqual([])
    const named = `import { act } from 'react'\nit('a', () => { act(() => { go() }) })`
    expect((findBareActs(named, 'x.test.tsx') as { hits: Hit[] }).hits).toHaveLength(1)
  })
  it('an unresolved global act in a test file', () =>
    expect((findBareActs(`it('a', () => { act(() => { go() }) })`, 'x.test.tsx') as { hits: Hit[] }).hits).toHaveLength(1))
})

describe('leaves a handled act alone', () => {
  it('await act(...)', () => expect(hits(`it('a', async () => { await act(async () => { go() }) })`)).toEqual([]))
  it('return act(...)', () => expect(hits(`function h() { return act(async () => { go() }) }`)).toEqual([]))
  it('a block-bodied callback that returns the act to a caller that uses it', () =>
    expect(hits(`it('a', async () => { await run(() => { return act(async () => { go() }) }) })`)).toEqual([]))
  it('an expression-bodied helper arrow returns the act', () =>
    expect(hits(`const flush = () => act(async () => { await Promise.resolve() })`)).toEqual([]))
  it('await expect(act(...)).rejects', () =>
    expect(hits(`it('a', async () => { await expect(act(async () => { go() })).rejects.toThrow() })`)).toEqual([]))
  it('await Promise.all([act(...), act(...)])', () =>
    expect(hits(`it('a', async () => { await Promise.all([act(async () => { a() }), act(async () => { b() })]) })`)).toEqual([]))
  it('await act(...).then(...)', () =>
    expect(hits(`it('a', async () => { await act(async () => { a() }).then(() => 1) })`)).toEqual([]))
  it('a decoy in a comment or a string', () =>
    expect(hits(`// act(() => { x() })\nconst s = 'act(() => { x() })'`)).toEqual([]))
})

describe('resolves `act` lexically: only React\'s act counts', () => {
  it('a local function named act is not React\'s', () => {
    const src = `function act(o) { return o }\nit('a', () => { act({ a: 1 }) })`
    expect((findBareActs(src, 'x.test.ts') as { hits: Hit[] }).hits).toEqual([])
  })
  it('a parameter named act shadows the import', () =>
    expect(hits(`function f(act) { act(() => { go() }) }`)).toEqual([]))
  it('a block-scoped const act shadows the import', () =>
    expect(hits(`function f() { const act = (o) => o; act({ a: 1 }) }`)).toEqual([]))
  it('an act imported from somewhere else is not React\'s', () => {
    const src = `import { act } from './my-act'\nit('a', () => { act(() => { go() }) })`
    expect((findBareActs(src, 'x.test.tsx') as { hits: Hit[] }).hits).toEqual([])
  })
  it('every React act call is counted in the census, handled or not', () => {
    expect(sites(`it('a', async () => { await act(async () => { a() }); act(() => { b() }) })`)).toBe(2)
  })
})

describe('the bare-act-ok opt-out', () => {
  it('a reasoned opt-out on the line above silences the site', () =>
    expect(hits(`it('a', () => {\n  // bare-act-ok: two clicks must land in ONE batch\n  act(() => { go() })\n})`)).toEqual([]))
  it('is honoured above the statement when the call sits on a later line of it', () =>
    expect(hits(`it('a', () => {\n  // bare-act-ok: asserts mid-batch\n  const p = wrap(\n    act(() => { go() }),\n  )\n})`)).toEqual([]))
  it('an opt-out with no reason is reported', () => {
    const h = hits(`it('a', () => {\n  // bare-act-ok:\n  act(() => { go() })\n})`)
    expect(h).toHaveLength(1)
    expect(h[0].kind).toBe('no-reason')
  })
  it('an opt-out two lines up does not count', () =>
    expect(hits(`it('a', () => {\n  // bare-act-ok: stale\n  const x = 1\n  act(() => { go() })\n})`)).toHaveLength(1))
})

describe('reporting', () => {
  it('reports 1-based line and column, in source order', () => {
    const h = hits(`it('a', () => {\n  act(() => { a() })\n  act(() => { b() })\n})`)
    // IMPORT adds one line
    expect(h.map((x) => [x.line, x.col])).toEqual([[3, 3], [4, 3]])
    expect(h[0].code).toContain('act(')
  })
})

describe('which files are scanned', () => {
  it('test files and __tests__ helpers, not app code or e2e', () => {
    expect(isScanned('components/Foo.test.tsx')).toBe(true)
    expect(isScanned('__tests__/helpers/confirm-dialog.tsx')).toBe(true)
    expect(isScanned('lib/__tests__/helpers/fake-profiles-db.ts')).toBe(true)
    expect(isScanned('components/Foo.tsx')).toBe(false)
    expect(isScanned('e2e/foo.test.ts')).toBe(false)
  })
})

describe('a tracked file that is missing on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bare-act-'))
  writeFileSync(join(dir, 'ok.test.tsx'), `${IMPORT}it('a', () => { act(() => { go() }) })`)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('scanTree skips it, still scans the rest, and names it', () => {
    const r = scanTree(['gone.test.tsx', 'ok.test.tsx'], dir) as { hits: unknown[]; missing: string[] }
    expect(r.missing).toEqual(['gone.test.tsx'])
    expect(r.hits).toHaveLength(1)
  })
  it('run() reports it in one line instead of an ENOENT stack, and does not fail the run', () => {
    const r = run(['__tests__/__deleted_but_tracked__.test.tsx'], { explicit: true }) as { code: number; out: string[] }
    expect(r.code).toBe(0)
    expect(r.out.join('\n')).toMatch(/skipped 1 tracked file\(s\) missing on disk/)
  })
})

describe('the anti-blindness self-test and census floors', () => {
  const all = listTestFiles() as string[]

  it('the self-test passes', () => expect(selfTest()).toBeNull())
  it('every directory and the act-site census are above their floors today', () => {
    expect(floorErrors(all, ACT_SITE_FLOOR + 1)).toEqual([])
  })
  it('a listing that lost components/ is flagged, even with the other directories intact', () => {
    const errs = floorErrors(all.filter((f) => !f.startsWith('components/')), ACT_SITE_FLOOR + 1) as string[]
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatch(/^components\/: only 0 file\(s\) scanned \(floor \d+\)/)
  })
  it('a resolver that recognises too few act calls is flagged', () => {
    const errs = floorErrors(all, 3) as string[]
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatch(/only 3 act\(\) call site\(s\) recognised/)
  })
  it('an empty listing trips every floor', () => {
    expect((floorErrors([], 0) as string[]).length).toBe(Object.keys(DIR_FLOORS).length + 1)
  })
  it('run() exits 2 (not 0) on a blind full-tree listing', () => {
    const r = run([], { explicit: false }) as { code: number; err: string[] }
    expect(r.code).toBe(2)
    expect(r.err.join('\n')).toMatch(/almost certainly blind/)
  })
})

describe('the swept tree', () => {
  it('has no unawaited act() today (the same verdict as `npm run lint:bare-act`)', () => {
    const r = run(listTestFiles() as string[]) as { code: number; err: string[] }
    expect(r.err.join('\n')).toBe('')
    expect(r.code).toBe(0)
  })
})
