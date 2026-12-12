// The in-page init script of the dup-window probe (e2e/fixtures/dup-probe-init.ts) is a string the fixture injects into
// every browser document. A slip in it never throws in Node: it shows up as a page-error in each document of the run
// (CI run 44022891103: INIT's closing `})()` followed by CTX_PROBE's opening `(` made the browser CALL INIT's result, so the
// context probe recorded nothing). Vitest excludes e2e/**, so the test lives here. It builds the exact string the fixture
// uses, with the context probe off and on, and runs it in node:vm against a minimal fake window / document.
import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { buildInitScript } from '../../e2e/fixtures/dup-probe-init'

type Fake = {
  sandbox: Record<string, unknown>
  logs: string[]
  intervals: Array<() => void>
  listeners: Record<string, Array<(e: unknown) => void>>
}

function fakeBrowser(): Fake {
  const logs: string[] = []
  const intervals: Array<() => void> = []
  const listeners: Record<string, Array<(e: unknown) => void>> = {}
  const sandbox: Record<string, unknown> = {
    console: { warn: (x: string) => logs.push(x) },
    performance: { now: () => 1234.5, getEntriesByType: () => [] },
    location: { pathname: '/p' },
    history: { pushState() {}, replaceState() {} },
    document: { querySelectorAll: () => [] },
    CSS: { escape: (s: string) => s },
    setInterval: (fn: () => void) => intervals.push(fn),
    fetch: () => Promise.resolve(),
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      ;(listeners[type] ??= []).push(fn)
    },
  }
  sandbox.window = sandbox
  return { sandbox, logs, intervals, listeners }
}

const run = (script: string, fake: Fake) => {
  vm.createContext(fake.sandbox)
  vm.runInContext(script, fake.sandbox)
}

describe('dup-probe init script', () => {
  it('flag off: runs without throwing, installs the scan and no React devtools hook', () => {
    const fake = fakeBrowser()
    expect(() => run(buildInitScript(false), fake)).not.toThrow()
    expect(fake.intervals).toHaveLength(1)
    expect(fake.listeners.error).toHaveLength(1)
    expect(fake.sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__).toBeUndefined()
    expect(() => fake.intervals[0]()).not.toThrow()
    expect(fake.logs).toEqual([])
  })

  it('flag on: runs without throwing and installs a hook React 19 will inject into and call', () => {
    const fake = fakeBrowser()
    expect(() => run(buildInitScript(true), fake)).not.toThrow()
    // INIT still ran (the second part must not have swallowed or replaced it).
    expect(fake.intervals).toHaveLength(1)
    expect(fake.listeners.error).toHaveLength(1)
    const hook = fake.sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ as Record<string, unknown> & {
      inject: (r: unknown) => number
      onCommitFiberRoot: (id: number, root: unknown) => void
    }
    expect(hook.supportsFiber).toBe(true)
    expect(hook.inject({})).toBe(1)
    for (const fn of ['checkDCE', 'onCommitFiberUnmount', 'onPostCommitFiberRoot']) expect(typeof hook[fn]).toBe('function')
    // No parked segment: the commit hook returns without walking (and without logging).
    expect(() => hook.onCommitFiberRoot(1, { current: {} })).not.toThrow()
    expect(fake.logs).toEqual([])
  })

  it('flag on: reports a changed provider value and a client-rendered dehydrated boundary while a segment is parked', () => {
    const fake = fakeBrowser()
    fake.sandbox.document = { querySelectorAll: () => [{}] } // one parked div[hidden][id^="S:"]
    run(buildInitScript(true), fake)
    const hook = fake.sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ as { onCommitFiberRoot: (id: number, root: unknown) => void }
    type Fiber = Record<string, unknown> & { alternate?: Fiber | null; child?: Fiber | null }
    const fiber = (o: Record<string, unknown>): Fiber => ({ alternate: null, child: null, sibling: null, return: null, index: 0, memoizedProps: {}, memoizedState: null, ...o })
    function Shell() {}
    const tree = (value: unknown, dehydrated: boolean) => {
      const root = fiber({ tag: 3 })
      const app = fiber({ tag: 0, type: Shell, return: root })
      const provider = fiber({ tag: 10, type: {}, return: app, memoizedProps: { value } })
      const boundary = fiber({ tag: 13, return: provider, memoizedState: dehydrated ? { dehydrated: { data: '$~' } } : null })
      root.child = app
      app.child = provider
      provider.child = boundary
      return { root, app, provider, boundary }
    }
    const before = tree({ a: 1, b: 1 }, true)
    const after = tree({ a: 1, b: 2 }, false)
    after.root.alternate = before.root
    after.app.alternate = before.app
    after.provider.alternate = before.provider
    after.boundary.alternate = before.boundary
    hook.onCommitFiberRoot(1, { current: after.root })
    const kinds = fake.logs.map((l) => l.split(' ')[1])
    expect(kinds).toEqual(['ctx-change', 'boundary-reveal'])
    expect(fake.logs[0]).toContain('"owner":"Shell"')
    expect(fake.logs[0]).toContain('"changed":["b"]')
    expect(fake.logs[1]).toContain('"marker":"$~"')
  })

  it('stuck-segment: logged for a segment parked past 1.5 s, skipped while a spec holds the reveal on purpose (__rvHold)', () => {
    const run1 = (hold: number) => {
      const fake = fakeBrowser()
      let now = 0
      fake.sandbox.performance = { now: () => now, getEntriesByType: () => [] }
      const seg = { id: 'S:1', querySelectorAll: () => [] as unknown[], contains: () => true }
      fake.sandbox.document = { querySelectorAll: () => [seg] }
      fake.sandbox.__rvHold = hold
      run(buildInitScript(false), fake)
      fake.intervals[0]() // first sight at t=0
      now = 2000
      fake.intervals[0]()
      return fake.logs
    }
    expect(run1(0).map((l) => l.split(' ')[1])).toEqual(['stuck-segment'])
    expect(run1(1)).toEqual([])
  })

  it('flag on: counts the commits that land while a segment is parked, and none otherwise', () => {
    const fake = fakeBrowser()
    run(buildInitScript(true), fake)
    const hook = fake.sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ as { onCommitFiberRoot: (id: number, root: unknown) => void }
    const root = { current: { tag: 3, child: null, alternate: null } }
    hook.onCommitFiberRoot(1, root)
    expect(fake.sandbox.__commitsWhileParked).toBeUndefined()
    fake.sandbox.document = { querySelectorAll: () => [{}] }
    hook.onCommitFiberRoot(1, root)
    hook.onCommitFiberRoot(1, root)
    expect(fake.sandbox.__commitsWhileParked).toBe(2)
  })

  it('flag on: counts every commit, and records the time of the FIRST commit seen while a segment was parked', () => {
    const fake = fakeBrowser()
    let now = 100
    fake.sandbox.performance = { now: () => now, getEntriesByType: () => [] }
    run(buildInitScript(true), fake)
    const hook = fake.sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ as { onCommitFiberRoot: (id: number, root: unknown) => void }
    const root = { current: { tag: 3, child: null, alternate: null } }
    hook.onCommitFiberRoot(1, root) // not parked
    expect(fake.sandbox.__commitsTotal).toBe(1)
    expect(fake.sandbox.__commitsWhileParked).toBeUndefined()
    expect(fake.sandbox.__firstParkedCommitAt).toBeUndefined()
    fake.sandbox.document = { querySelectorAll: () => [{}] }
    now = 250
    hook.onCommitFiberRoot(1, root)
    now = 900
    hook.onCommitFiberRoot(1, root)
    expect(fake.sandbox.__commitsTotal).toBe(3)
    expect(fake.sandbox.__commitsWhileParked).toBe(2)
    expect(fake.sandbox.__firstParkedCommitAt).toBe(250)
  })

  it('the two parts are separate statements (an IIFE straight after an IIFE is a call)', () => {
    expect(buildInitScript(true)).toMatch(/\}\)\(\);\n\(\(\) => \{/)
  })
})
