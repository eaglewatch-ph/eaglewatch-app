// lib/monitoring/hydration-signal.test.ts
import { describe, it, expect, vi } from 'vitest'
import {
  classifyHydrationArgs,
  isStreamingRsCrash,
  routeTemplate,
  installHydrationTap,
  HYDRATION_SIGNAL_MESSAGE,
  WHERE_NO_REDRAW,
  WHERE_LOCATE_FAILED,
  type HydrationSentry,
  type HydrationLocator,
} from './hydration-signal'
import type { RedrawSnapshot } from './hydration-redraw'
import { isIgnoredBrowserError } from './ignore-errors'

const MINIFIED_418 =
  'Minified React error #418; visit https://react.dev/errors/418?args[]=text&args[]= for the full message'

describe('classifyHydrationArgs', () => {
  it('recognises minified React hydration errors', () => {
    expect(classifyHydrationArgs([`Uncaught Error: ${MINIFIED_418}`])).toBe('418')
    expect(classifyHydrationArgs([new Error('Minified React error #425')])).toBe('425')
    expect(classifyHydrationArgs([new Error('Minified React error #423; visit …')])).toBe('423')
  })
  it('recognises the unminified (dev) wording', () => {
    expect(
      classifyHydrationArgs(["Hydration failed because the server rendered HTML didn't match the client."]),
    ).toBe('hydration')
    expect(
      classifyHydrationArgs([
        "A tree hydrated but some attributes of the server rendered HTML didn't match the client properties.",
      ]),
    ).toBe('hydration')
  })
  it('finds the signal in any argument, not just the first', () => {
    expect(classifyHydrationArgs(['%s', new Error(MINIFIED_418)])).toBe('418')
  })
  it('ignores everything else', () => {
    expect(classifyHydrationArgs(['Warning: Each child in a list should have a unique "key"'])).toBeNull()
    expect(classifyHydrationArgs(['Password did not match'])).toBeNull()
    expect(classifyHydrationArgs([new Error('Minified React error #31')])).toBeNull()
    expect(classifyHydrationArgs([{ message: MINIFIED_418 }, 42, null, undefined])).toBeNull()
    expect(classifyHydrationArgs([])).toBeNull()
  })
  it('never classifies its own report (no feedback loop)', () => {
    expect(classifyHydrationArgs([HYDRATION_SIGNAL_MESSAGE])).toBeNull()
  })
})

describe('HYDRATION_SIGNAL_MESSAGE', () => {
  it('avoids the wording the Sentry hydration inbound filter and our ignoreErrors match', () => {
    expect(HYDRATION_SIGNAL_MESSAGE).not.toMatch(/Hydration failed|#418|#423|#425|did(?:n't| not) match/i)
    expect(isIgnoredBrowserError(HYDRATION_SIGNAL_MESSAGE)).toBe(false)
  })
})

describe('isStreamingRsCrash', () => {
  const MSG = "Cannot read properties of null (reading 'parentNode')"
  it('matches the EWIAPP-27/28 shape', () => {
    expect(isStreamingRsCrash({ message: MSG, frames: [undefined, '$RS'] })).toBe(true)
    expect(isStreamingRsCrash({ message: `TypeError: ${MSG}`, frames: ['window.$RS'] })).toBe(true)
  })
  it('needs both the message and an $RS frame', () => {
    expect(isStreamingRsCrash({ message: MSG, frames: ['foo'] })).toBe(false)
    expect(isStreamingRsCrash({ message: MSG, frames: [] })).toBe(false)
    expect(isStreamingRsCrash({ message: "Cannot read properties of null (reading 'x')", frames: ['$RS'] })).toBe(false)
    expect(isStreamingRsCrash({ message: MSG, frames: ['$RSX'] })).toBe(false)
  })
})

describe('routeTemplate', () => {
  it('collapses uuids and numeric ids so routes group', () => {
    expect(routeTemplate('/dashboard/guards/0b6f2ab1-7c0b-432a-b60e-b2807d913bfc/profile')).toBe(
      '/dashboard/guards/:id/profile',
    )
    expect(routeTemplate('/dashboard/manhour/dar/90001/2026-09-30')).toBe('/dashboard/manhour/dar/:n/2026-09-30')
    expect(routeTemplate('/dashboard/reports/guard/soundoff')).toBe('/dashboard/reports/guard/soundoff')
  })
})

// ---- installHydrationTap: integration with a fake lazy-Sentry -------------

/** Mimics lib/monitoring/sentry-lazy.ts: ready callbacks queue until the FIRST
 *  successful load and survive failed ones; once up, onReady fires synchronously. */
function fakeLazySentry() {
  const sentry = { captureMessage: vi.fn<HydrationSentry['captureMessage']>() }
  let up = false
  const queue: Array<(s: HydrationSentry) => void> = []
  const onReady = vi.fn((cb: (s: HydrationSentry) => void) => {
    if (up) cb(sentry)
    else queue.push(cb)
  })
  const kickLoad = vi.fn()
  return {
    sentry,
    onReady,
    kickLoad,
    queueLength: () => queue.length,
    /** A failed chunk load: nothing drains, callbacks stay queued. */
    failLoad() {},
    succeedLoad() {
      up = true
      for (const cb of queue.splice(0)) cb(sentry)
    },
  }
}

function fakeTarget() {
  const listeners = new Map<string, Array<(e: Event) => void>>()
  return {
    addEventListener: vi.fn((type: string, cb: (e: Event) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), cb])
    }),
    removeEventListener: vi.fn(),
    dispatch(type: string, e: object) {
      for (const cb of listeners.get(type) ?? []) cb(e as Event)
    },
  }
}

function setup(pathname = '/dashboard/reports/guard/soundoff') {
  const lazy = fakeLazySentry()
  const orig = vi.fn()
  const con = { error: orig as (...args: unknown[]) => void }
  const target = fakeTarget()
  let path = pathname
  installHydrationTap({
    console: con,
    target,
    kickLoad: lazy.kickLoad,
    onReady: lazy.onReady,
    pathname: () => path,
  })
  return { lazy, orig, con, target, setPath: (p: string) => (path = p) }
}

const EXPECTED_CONTEXT = {
  level: 'warning',
  tags: { hydration_kind: '418', route: '/dashboard/reports/guard/soundoff', hydration_nav: 'none' },
  fingerprint: ['hydration-mismatch', '418', '/dashboard/reports/guard/soundoff'],
}

describe('installHydrationTap', () => {
  it('(a) always calls the original console.error with identical args', () => {
    const { orig, con } = setup()
    const err = new Error(MINIFIED_418)
    con.error('prefix', err, 3)
    con.error('unrelated')
    expect(orig).toHaveBeenNthCalledWith(1, 'prefix', err, 3)
    expect(orig).toHaveBeenNthCalledWith(2, 'unrelated')
  })

  it('(b) a #418 console.error + successful load → one captureMessage with tags + fingerprint', () => {
    const { lazy, con } = setup()
    con.error(new Error(MINIFIED_418))
    expect(lazy.kickLoad).toHaveBeenCalledTimes(1)
    expect(lazy.sentry.captureMessage).not.toHaveBeenCalled()
    lazy.succeedLoad()
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
    expect(lazy.sentry.captureMessage).toHaveBeenCalledWith(HYDRATION_SIGNAL_MESSAGE, EXPECTED_CONTEXT)
  })

  it('(b2) the React 19 reportError path (window "error" event) is reported too', () => {
    // Next 15 hands recoverable errors to window.reportError, which dispatches
    // an ErrorEvent on window and never touches console.error.
    const { lazy, target } = setup()
    target.dispatch('error', { error: new Error(MINIFIED_418), message: `Uncaught Error: ${MINIFIED_418}` })
    lazy.succeedLoad()
    expect(lazy.sentry.captureMessage).toHaveBeenCalledWith(HYDRATION_SIGNAL_MESSAGE, EXPECTED_CONTEXT)
  })

  it('(c) the same kind+route twice — via either path — is captured once', () => {
    const { lazy, con, target } = setup()
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    target.dispatch('error', { error: new Error(MINIFIED_418) })
    con.error(MINIFIED_418)
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
  })

  it('(c2) a different route or kind is its own signal', () => {
    const { lazy, con, setPath } = setup()
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    con.error(new Error('Minified React error #425'))
    setPath('/dashboard/admin')
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(3)
  })

  it('(c3) the route tag is templated, but a moved report is kept apart from an unmoved one', () => {
    const { lazy, con, setPath } = setup('/dashboard/guards/0b6f2ab1-7c0b-432a-b60e-b2807d913bfc')
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    setPath('/dashboard/guards/1c7a3bc2-8d1c-432a-b60e-b2807d913bfc')
    con.error(new Error(MINIFIED_418))
    // Distinct fingerprints, so the moved report must not be deduped against the unmoved one.
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(2)
    const [first, second] = lazy.sentry.captureMessage.mock.calls
    expect(first[1].tags.route).toBe('/dashboard/guards/:id')
    expect(first[1].tags.hydration_nav).toBe('none')
    expect(second[1].tags.route).toBe('/dashboard/guards/:id')
    expect(second[1].tags.hydration_nav).toBe('moved')
    // A repeated moved event (same load, same current path) is still one report.
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(2)
  })

  it('(c3b) moving between two ids of one template is flagged moved, with no id in the report', () => {
    const A = '0b6f2ab1-7c0b-432a-b60e-b2807d913bfc'
    const B = '1c7a3bc2-8d1c-432a-b60e-b2807d913bfd'
    const { lazy, con, setPath } = setup(`/dashboard/guards/${A}`)
    lazy.succeedLoad()
    setPath(`/dashboard/guards/${B}`)
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
    const [, ctx] = lazy.sentry.captureMessage.mock.calls[0]
    expect(ctx.tags.route).toBe('/dashboard/guards/:id')
    expect(ctx.tags.hydration_nav).toBe('moved')
    expect(ctx.tags.route_at_report).toBe('/dashboard/guards/:id')
    expect(ctx.fingerprint).toEqual(['hydration-mismatch', '418', '/dashboard/guards/:id', 'nav-during-hydration'])
    const wire = JSON.stringify(lazy.sentry.captureMessage.mock.calls[0])
    expect(wire).not.toContain(A)
    expect(wire).not.toContain(B)
  })

  it('(c3c) an unreadable load pathname falls back to the current route, not moved', () => {
    const lazy = fakeLazySentry()
    const con = { error: vi.fn() as (...args: unknown[]) => void }
    let calls = 0
    installHydrationTap({
      console: con,
      target: fakeTarget(),
      kickLoad: lazy.kickLoad,
      onReady: lazy.onReady,
      pathname: () => {
        if (calls++ === 0) throw new Error('no location yet')
        return '/dashboard/training'
      },
    })
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    const [, ctx] = lazy.sentry.captureMessage.mock.calls[0]
    expect(ctx.tags).toEqual({ hydration_kind: '418', route: '/dashboard/training', hydration_nav: 'none' })
    expect(ctx.fingerprint).toEqual(['hydration-mismatch', '418', '/dashboard/training'])
  })

  it('(c4) navigation during hydration → filed under the LOAD route, flagged moved, grouped apart', () => {
    const { lazy, con, setPath } = setup('/dashboard/reports/guard/soundoff')
    lazy.succeedLoad()
    setPath('/dashboard/reports/guard/soundoff/new')
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
    expect(lazy.sentry.captureMessage).toHaveBeenCalledWith(HYDRATION_SIGNAL_MESSAGE, {
      level: 'warning',
      tags: {
        hydration_kind: '418',
        route: '/dashboard/reports/guard/soundoff',
        hydration_nav: 'moved',
        route_at_report: '/dashboard/reports/guard/soundoff/new',
      },
      fingerprint: ['hydration-mismatch', '418', '/dashboard/reports/guard/soundoff', 'nav-during-hydration'],
    })
  })

  it('(c5) an unmoved page: hydration_nav none, no route_at_report, fingerprint keeps its shape', () => {
    const { lazy, con } = setup('/dashboard/training')
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    const ctx = lazy.sentry.captureMessage.mock.calls[0][1]
    expect(ctx.tags).toEqual({ hydration_kind: '418', route: '/dashboard/training', hydration_nav: 'none' })
    expect(ctx.tags).not.toHaveProperty('route_at_report')
    expect(ctx.fingerprint).toEqual(['hydration-mismatch', '418', '/dashboard/training'])
  })

  it('(c6) the same load route reported from two other pages is two signals (dedupe key has both)', () => {
    const { lazy, con, setPath } = setup('/dashboard/reports/guard')
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    setPath('/dashboard/training')
    con.error(new Error(MINIFIED_418))
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(2)
  })

  it('(d) a non-hydration error neither loads the SDK nor queues a callback', () => {
    const { lazy, con, target } = setup()
    con.error(new Error('boom'))
    target.dispatch('error', { error: new Error('boom'), message: 'boom' })
    expect(lazy.kickLoad).not.toHaveBeenCalled()
    expect(lazy.onReady).not.toHaveBeenCalled()
  })

  it('(e) installing twice on the same console does not double-wrap', () => {
    const lazy = fakeLazySentry()
    const orig = vi.fn()
    const con = { error: orig as (...args: unknown[]) => void }
    const target = fakeTarget()
    const opts = { console: con, target, kickLoad: lazy.kickLoad, onReady: lazy.onReady, pathname: () => '/x' }
    installHydrationTap(opts)
    const once = con.error
    installHydrationTap(opts)
    expect(con.error).toBe(once)
    expect(target.addEventListener).toHaveBeenCalledTimes(1)
    con.error(new Error(MINIFIED_418))
    expect(orig).toHaveBeenCalledTimes(1)
  })

  it('(f) first load fails, a later one succeeds → the signal is captured exactly once', () => {
    const { lazy, con } = setup()
    con.error(new Error(MINIFIED_418))
    lazy.failLoad()
    expect(lazy.sentry.captureMessage).not.toHaveBeenCalled()
    // A repeat between the two loads re-kicks the load (it may be the retry
    // that succeeds) but must NOT queue a second callback…
    con.error(new Error(MINIFIED_418))
    expect(lazy.kickLoad).toHaveBeenCalledTimes(2)
    expect(lazy.queueLength()).toBe(1)
    lazy.succeedLoad()
    // …and the original signal was not dropped as "already reported".
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
  })

  it('(g) a throwing kickLoad / onReady never escapes console.error or the error listener', () => {
    const orig = vi.fn()
    const con = { error: orig as (...args: unknown[]) => void }
    const target = fakeTarget()
    installHydrationTap({
      console: con,
      target,
      kickLoad: () => {
        throw new Error('chunk blew up')
      },
      onReady: () => {
        throw new Error('ready blew up')
      },
      pathname: () => '/x',
    })
    expect(() => con.error(new Error(MINIFIED_418))).not.toThrow()
    expect(() => target.dispatch('error', { error: new Error(MINIFIED_418) })).not.toThrow()
    expect(orig).toHaveBeenCalledTimes(1)
  })

  it('(g1) an onReady that throws once does not strand the signal as pending', () => {
    const lazy = fakeLazySentry()
    const con = { error: vi.fn() as (...args: unknown[]) => void }
    let first = true
    installHydrationTap({
      console: con,
      target: fakeTarget(),
      kickLoad: lazy.kickLoad,
      onReady: (cb) => {
        if (first) {
          first = false
          throw new Error('ready blew up')
        }
        lazy.onReady(cb)
      },
      pathname: () => '/x',
    })
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
  })

  it('(g3) a throwing captureMessage never escapes the ready callback (it would abort sentry-lazy’s drain loop)', () => {
    const { lazy, con } = setup()
    con.error(new Error(MINIFIED_418))
    lazy.sentry.captureMessage.mockImplementationOnce(() => {
      throw new Error('transport')
    })
    expect(() => lazy.succeedLoad()).not.toThrow()
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(2)
  })

  it('(g2) a throwing captureMessage leaves the signal retryable rather than lost', () => {
    const { lazy, con } = setup()
    lazy.succeedLoad()
    lazy.sentry.captureMessage.mockImplementationOnce(() => {
      throw new Error('transport')
    })
    expect(() => con.error(new Error(MINIFIED_418))).not.toThrow()
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(2)
    con.error(new Error(MINIFIED_418))
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(2)
  })
})

// ---- the optional locator: WHERE the mismatch was -------------------------

const SNAP = { groups: [] } as unknown as RedrawSnapshot
const LOC = {
  where: 'main > section[soundoff-list] > ul > li:2 > time > #text',
  server: '"Xxx 9, 2026, 10:42 XX"',
  client: '"Xxx 9, 2026 xx 10:42 XX"',
  groups: 1,
}
const settle = () => new Promise((r) => setTimeout(r, 0))

function setupLocated(locator: HydrationLocator) {
  const lazy = fakeLazySentry()
  const con = { error: vi.fn() as (...args: unknown[]) => void }
  installHydrationTap({
    console: con,
    target: fakeTarget(),
    kickLoad: lazy.kickLoad,
    onReady: lazy.onReady,
    pathname: () => '/dashboard/reports/guard/soundoff',
    locator,
  })
  return { lazy, con }
}

describe('installHydrationTap with a locator', () => {
  it('(l1) takes the snapshot synchronously at the signal, then reports where — same fingerprint', async () => {
    const locator = { take: vi.fn(() => SNAP), describe: vi.fn(async () => LOC) }
    const { lazy, con } = setupLocated(locator)
    con.error(new Error(MINIFIED_418))
    // Before the SDK is up: React's swap is only pending in the observer until this task ends.
    expect(locator.take).toHaveBeenCalledTimes(1)
    expect(locator.describe).not.toHaveBeenCalled()
    lazy.succeedLoad()
    await settle()
    expect(locator.describe).toHaveBeenCalledWith(SNAP)
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
    expect(lazy.sentry.captureMessage).toHaveBeenCalledWith(HYDRATION_SIGNAL_MESSAGE, {
      ...EXPECTED_CONTEXT,
      tags: { ...EXPECTED_CONTEXT.tags, hydration_where: LOC.where },
      extra: { hydration_server: LOC.server, hydration_client: LOC.client, hydration_redraws: 1 },
    })
  })

  it('(l2) no redraw recorded → still reported, tagged no-redraw-seen, nothing lazy loaded', async () => {
    const locator = { take: vi.fn(() => null), describe: vi.fn(async () => LOC) }
    const { lazy, con } = setupLocated(locator)
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    await settle()
    expect(locator.describe).not.toHaveBeenCalled()
    expect(lazy.sentry.captureMessage).toHaveBeenCalledWith(HYDRATION_SIGNAL_MESSAGE, {
      ...EXPECTED_CONTEXT,
      tags: { ...EXPECTED_CONTEXT.tags, hydration_where: WHERE_NO_REDRAW },
    })
  })

  it('(l3) the lazy comparison fails to load → still reported once, tagged locate-failed', async () => {
    const locator = { take: vi.fn(() => SNAP), describe: vi.fn(() => Promise.reject(new Error('chunk'))) }
    const { lazy, con } = setupLocated(locator)
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    await settle()
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
    expect(lazy.sentry.captureMessage.mock.calls[0][1].tags.hydration_where).toBe(WHERE_LOCATE_FAILED)
  })

  it('(l4) a throwing take() or describe() never escapes and never costs the count', async () => {
    for (const locator of [
      { take: vi.fn(() => { throw new Error('take') }), describe: vi.fn(async () => LOC) },
      { take: vi.fn(() => SNAP), describe: vi.fn(() => { throw new Error('sync') }) },
    ]) {
      const { lazy, con } = setupLocated(locator as unknown as HydrationLocator)
      lazy.succeedLoad()
      expect(() => con.error(new Error(MINIFIED_418))).not.toThrow()
      await settle()
      expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
    }
  })

  it('(l5) repeats while the comparison is in flight neither re-take nor double-report', async () => {
    const locator = { take: vi.fn(() => SNAP), describe: vi.fn(async () => LOC) }
    const { lazy, con } = setupLocated(locator)
    lazy.succeedLoad()
    con.error(new Error(MINIFIED_418))
    con.error(new Error(MINIFIED_418))
    await settle()
    con.error(new Error(MINIFIED_418))
    await settle()
    expect(locator.take).toHaveBeenCalledTimes(1)
    expect(lazy.sentry.captureMessage).toHaveBeenCalledTimes(1)
  })
})
