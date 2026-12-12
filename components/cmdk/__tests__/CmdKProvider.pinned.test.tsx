/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

type Site = { id: string; name: string; city: string | null; area: string | null; client_name: string | null }
const site = (id: string): Site => ({ id, name: `Site ${id}`, city: null, area: null, client_name: null })

const m = vi.hoisted(() => ({
  get: vi.fn(),
  unpin: vi.fn(),
  toastError: vi.fn(),
}))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({
  getPinnedDetachments: m.get,
  unpinDetachment: m.unpin,
}))
// The provider refreshes the router after an unpin on a pin-consumer page.
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { error: m.toastError, warning: vi.fn() } }))

import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { dispatchPinsChanged, PINS_CHANGED_EVENT } from '@/lib/dashboard/pins-event'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
type Def<T> = ReturnType<typeof deferred<T>>

let ctx: ReturnType<typeof useCmdK>
function Probe() {
  ctx = useCmdK()
  return (
    <div>
      <span data-testid="state">{ctx.pinnedSites === null ? 'null' : ctx.pinnedSites.map((p) => p.id).join(',') || 'empty'}</span>
    </div>
  )
}
const shown = () => screen.getByTestId('state').textContent

function setup(entitySearch = true, entityMode?: 'admin' | 'portal') {
  return render(
    <CmdKProvider userId="u1" entitySearch={entitySearch} entityMode={entityMode} pages={[]} commands={[]}>
      <Probe />
    </CmdKProvider>,
  )
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const setOpen = (v: boolean) => act(async () => { ctx.setOpen(v) })

/** Queue of deferred reads; once drained, a read resolves with `fallback`. */
let reads: Def<Site[]>[]
let fallback: Site[]
function queueRead() {
  const d = deferred<Site[]>()
  reads.push(d)
  return d
}

beforeEach(() => {
  localStorage.clear()
  reads = []
  fallback = []
  m.get.mockReset().mockImplementation(() => reads.shift()?.promise ?? Promise.resolve(fallback))
  m.unpin.mockReset()
  m.toastError.mockReset()
})
afterEach(() => cleanup())

describe('lazy load', () => {
  it('does not read pins until the palette opens', async () => {
    setup()
    await flush()
    expect(m.get).not.toHaveBeenCalled()
    expect(shown()).toBe('null')
  })

  it('reads once per open and shows the result', async () => {
    fallback = [site('a'), site('b')]
    setup()
    await setOpen(true)
    await flush()
    expect(m.get).toHaveBeenCalledTimes(1)
    expect(shown()).toBe('a,b')
  })

  it('a reopen shows the cached list at once, then replaces it with the fresh read', async () => {
    fallback = [site('a')]
    setup()
    await setOpen(true); await flush()
    await setOpen(false)
    const second = queueRead()
    await setOpen(true)
    expect(m.get).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('a') // cache, while the read is in flight
    await act(async () => { second.resolve([site('a'), site('c')]) })
    expect(shown()).toBe('a,c')
  })

  it('a close-then-reopen with no gap (exit animation) still refetches', async () => {
    fallback = [site('a')]
    setup()
    await setOpen(true); await flush()
    expect(m.get).toHaveBeenCalledTimes(1)
    // Results never remounts here (the Radix exit animation keeps it alive), so
    // the provider's own open effect is what must fire.
    await setOpen(false)
    await setOpen(true); await flush()
    expect(m.get).toHaveBeenCalledTimes(2)
  })

  it('joins a read already in flight (no duplicate request)', async () => {
    const first = queueRead()
    setup()
    await setOpen(true)
    await setOpen(false)
    await setOpen(true)
    expect(m.get).toHaveBeenCalledTimes(1)
    await act(async () => { first.resolve([site('a')]) })
    expect(shown()).toBe('a')
  })

  it('non-admins never read pins or subscribe to changes', async () => {
    setup(false)
    await setOpen(true); await flush()
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: true }) })
    await act(async () => { await ctx.unpinSite('a') })
    expect(m.get).not.toHaveBeenCalled()
    expect(m.unpin).not.toHaveBeenCalled()
    expect(ctx.pinnedSites).toBeNull()
  })

  it('portal mode (supervisors / SAs with entity search) never reads pins, never unpins, ignores pin events', async () => {
    fallback = [site('a')]
    setup(true, 'portal')
    await setOpen(true); await flush()
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: true }) })
    await flush()
    await act(async () => { await ctx.unpinSite('a') })
    expect(m.get).not.toHaveBeenCalled()
    expect(m.unpin).not.toHaveBeenCalled()
    expect(ctx.pinnedSites).toBeNull()
    expect(ctx.pinnedSiteName('a')).toBeUndefined()
    expect(ctx.entitySearch).toBe(true)
    expect(ctx.entityMode).toBe('portal')
  })

  it('admin mode is the default and still reads pins', async () => {
    fallback = [site('a')]
    setup(true)
    await setOpen(true); await flush()
    expect(ctx.entityMode).toBe('admin')
    expect(m.get).toHaveBeenCalledTimes(1)
    expect(shown()).toBe('a')
  })
})

describe('failed reads', () => {
  it('a rejected first read leaves no list (and does not throw)', async () => {
    const d = queueRead()
    setup()
    await setOpen(true)
    await act(async () => { d.reject(new Error('boom')) })
    expect(shown()).toBe('null')
    expect(m.toastError).not.toHaveBeenCalled()
  })

  it('a rejected later read keeps the previous list', async () => {
    fallback = [site('a')]
    setup()
    await setOpen(true); await flush()
    await setOpen(false)
    const d = queueRead()
    await setOpen(true)
    await act(async () => { d.reject(new Error('boom')) })
    expect(shown()).toBe('a')
  })

  it('after a rejection the next open reads again', async () => {
    const d = queueRead()
    setup()
    await setOpen(true)
    await act(async () => { d.reject(new Error('boom')) })
    await setOpen(false)
    fallback = [site('a')]
    await setOpen(true); await flush()
    expect(m.get).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('a')
  })
})

describe('ordering', () => {
  it('a slow first read cannot overwrite a newer one', async () => {
    const slow = queueRead()
    const fast = queueRead()
    setup()
    await setOpen(true) // read 1 (slow)
    // A pin changed elsewhere while read 1 is in flight: read 1 may predate it.
    await act(async () => { dispatchPinsChanged({ id: 'z', pinned: true }) }) // read 2 (fast)
    expect(m.get).toHaveBeenCalledTimes(2)
    await act(async () => { fast.resolve([site('b')]) })
    expect(shown()).toBe('b')
    await act(async () => { slow.resolve([site('a')]) })
    expect(shown()).toBe('b')
  })

  it('a read resolving after the provider unmounted is harmless (no throw)', async () => {
    const d = queueRead()
    const { unmount } = setup()
    await setOpen(true)
    unmount()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await act(async () => { d.resolve([site('a')]) })
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })
})

describe('unpinSite', () => {
  async function loaded(ids: string[]) {
    fallback = ids.map(site)
    setup()
    await setOpen(true); await flush()
    expect(shown()).toBe(ids.join(','))
  }
  const events = () => {
    const seen: unknown[] = []
    const on = (e: Event) => seen.push((e as CustomEvent).detail)
    window.addEventListener(PINS_CHANGED_EVENT, on)
    return { seen, off: () => window.removeEventListener(PINS_CHANGED_EVENT, on) }
  }

  it('hides the row at once, then drops it on success and broadcasts exactly once', async () => {
    await loaded(['a', 'b'])
    const u = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReturnValue(u.promise)
    const ev = events()
    let done!: Promise<void>
    await act(async () => { done = ctx.unpinSite('a') })
    expect(shown()).toBe('b')
    expect(ctx.isUnpinPending('a')).toBe(true)
    expect(ev.seen).toHaveLength(0) // not before the write lands
    await act(async () => { u.resolve({ ok: true, pinned: ['b'] }); await done })
    expect(shown()).toBe('b')
    expect(ctx.isUnpinPending('a')).toBe(false)
    expect(ev.seen).toEqual([{ id: 'a', pinned: false }])
    expect(m.get).toHaveBeenCalledTimes(1) // own event does not trigger a re-read
    expect(m.toastError).not.toHaveBeenCalled()
    ev.off()
  })

  it('a read that resolves after the unpin started cannot resurrect the row', async () => {
    await loaded(['a', 'b'])
    await setOpen(false)
    const stale = queueRead()
    await setOpen(true) // read 2, in flight
    const u = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReturnValue(u.promise)
    let done!: Promise<void>
    await act(async () => { done = ctx.unpinSite('a') })
    await act(async () => { stale.resolve([site('a'), site('b')]) }) // pre-write data
    expect(shown()).toBe('b')
    fallback = [site('b')] // the server's truth once the write has landed (the dropped read is re-issued)
    await act(async () => { u.resolve({ ok: true, pinned: ['b'] }); await done })
    expect(shown()).toBe('b')
  })

  it('a read that is still in flight when the unpin settles cannot resurrect it either', async () => {
    await loaded(['a', 'b'])
    await setOpen(false)
    const stale = queueRead()
    await setOpen(true)
    const u = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReturnValue(u.promise)
    let done!: Promise<void>
    await act(async () => { done = ctx.unpinSite('a') })
    fallback = [site('b')] // what the re-read after settle sees
    await act(async () => { u.resolve({ ok: true, pinned: ['b'] }); await done })
    await act(async () => { stale.resolve([site('a'), site('b')]) })
    expect(shown()).toBe('b')
  })

  it('a reopen (new read) during a pending unpin keeps the row hidden', async () => {
    await loaded(['a', 'b'])
    const u = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReturnValue(u.promise)
    let done!: Promise<void>
    await act(async () => { done = ctx.unpinSite('a') })
    await setOpen(false)
    fallback = [site('a'), site('b')] // the server has not applied the write yet
    await setOpen(true); await flush()
    expect(m.get).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('b')
    await act(async () => { u.resolve({ ok: true, pinned: ['b'] }); await done })
    expect(shown()).toBe('b')
  })

  it('overlapping unpins are independent: one failing brings back only that one', async () => {
    await loaded(['a', 'b', 'c'])
    const ua = deferred<{ ok: true; pinned: string[] }>()
    const ub = deferred<{ error: string }>()
    m.unpin.mockImplementation((id: string) => (id === 'a' ? ua.promise : ub.promise))
    const ev = events()
    let doneA!: Promise<void>
    let doneB!: Promise<void>
    await act(async () => { doneA = ctx.unpinSite('a'); doneB = ctx.unpinSite('b') })
    expect(shown()).toBe('c')
    await act(async () => { ua.resolve({ ok: true, pinned: ['b', 'c'] }); await doneA })
    expect(shown()).toBe('c') // b is still pending
    fallback = [site('b'), site('c')] // server truth after b's failure
    await act(async () => { ub.resolve({ error: 'Too many requests.' }); await doneB })
    expect(m.toastError).toHaveBeenCalledTimes(1)
    expect(m.toastError).toHaveBeenCalledWith('Too many requests.')
    expect(shown()).toBe('b,c')
    expect(ev.seen).toEqual([{ id: 'a', pinned: false }]) // never for the failed one
    ev.off()
  })

  it('overlapping unpins reach the server one at a time (read-modify-write cannot interleave)', async () => {
    await loaded(['a', 'b', 'c'])
    // A server whose write is read-modify-write, like unpinDetachment: it reads the
    // list when the call STARTS and writes (derived from that read) when it ends.
    let server = ['a', 'b', 'c']
    const calls: { id: string; resolve: () => void }[] = []
    m.unpin.mockImplementation((id: string) => new Promise((res) => {
      const read = [...server]
      calls.push({
        id,
        resolve: () => { server = read.filter((p) => p !== id); res({ ok: true, pinned: server }) },
      })
    }))
    let doneA!: Promise<void>
    let doneB!: Promise<void>
    await act(async () => { doneA = ctx.unpinSite('a'); doneB = ctx.unpinSite('b') })
    expect(shown()).toBe('c') // both hidden at once
    expect(calls.map((c) => c.id)).toEqual(['a']) // b has not been sent yet
    await act(async () => { calls[0].resolve(); await doneA })
    expect(calls.map((c) => c.id)).toEqual(['a', 'b']) // b starts only after a settled
    expect(shown()).toBe('c')
    await act(async () => { calls[1].resolve(); await doneB })
    expect(server).toEqual(['c']) // a was not resurrected by b's write
    expect(shown()).toBe('c')
  })

  it('a failed unpin does not break the queue: the next one still goes out', async () => {
    await loaded(['a', 'b', 'c'])
    m.unpin.mockImplementation(async (id: string) => {
      if (id === 'a') throw new Error('network')
      return { ok: true, pinned: ['a', 'c'] }
    })
    fallback = [site('a'), site('c')]
    let doneA!: Promise<void>
    let doneB!: Promise<void>
    await act(async () => { doneA = ctx.unpinSite('a'); doneB = ctx.unpinSite('b') })
    await act(async () => { await doneA; await doneB })
    expect(m.unpin.mock.calls).toEqual([['a'], ['b']])
    expect(m.toastError).toHaveBeenCalledTimes(1)
    expect(shown()).toBe('a,c')
  })

  it('a read dropped by the generation bump that already resolved is re-issued after the unpin settles', async () => {
    await loaded(['a', 'b'])
    await setOpen(false)
    const read = queueRead()
    await setOpen(true) // read 2, in flight
    const u = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReturnValue(u.promise)
    let done!: Promise<void>
    await act(async () => { done = ctx.unpinSite('a') }) // bumps the generation: read 2 is now stale
    await act(async () => { read.resolve([site('a'), site('b'), site('c')]) }) // lands, dropped
    expect(shown()).toBe('b')
    fallback = [site('b'), site('c')] // c was pinned elsewhere meanwhile
    await act(async () => { u.resolve({ ok: true, pinned: ['b', 'c'] }); await done })
    expect(m.get).toHaveBeenCalledTimes(3)
    expect(shown()).toBe('b,c')
  })

  it('a dropped read is NOT re-issued when the palette has been closed', async () => {
    await loaded(['a', 'b'])
    await setOpen(false)
    const read = queueRead()
    await setOpen(true)
    const u = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReturnValue(u.promise)
    let done!: Promise<void>
    await act(async () => { done = ctx.unpinSite('a') })
    await act(async () => { read.resolve([site('a'), site('b')]) })
    await setOpen(false)
    await act(async () => { u.resolve({ ok: true, pinned: ['b'] }); await done })
    expect(m.get).toHaveBeenCalledTimes(2) // the next open reads fresh
  })

  it('a returned {error} toasts it, re-reads, and never broadcasts', async () => {
    await loaded(['a', 'b'])
    m.unpin.mockResolvedValue({ error: 'Failed to unpin.' })
    const ev = events()
    await act(async () => { await ctx.unpinSite('a') })
    expect(m.toastError).toHaveBeenCalledWith('Failed to unpin.')
    expect(m.get).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('a,b')
    expect(ev.seen).toHaveLength(0)
    ev.off()
  })

  it('a thrown action toasts, re-reads, and never broadcasts', async () => {
    await loaded(['a', 'b'])
    m.unpin.mockRejectedValue(new Error('network'))
    const ev = events()
    await act(async () => { await ctx.unpinSite('a') })
    expect(m.toastError).toHaveBeenCalledWith('Failed to unpin.')
    expect(m.get).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('a,b')
    expect(ev.seen).toHaveLength(0)
    ev.off()
  })

  it('a second unpin of a site already pending is ignored', async () => {
    await loaded(['a', 'b'])
    const u = deferred<{ ok: true; pinned: string[] }>()
    m.unpin.mockReturnValue(u.promise)
    let done!: Promise<void>
    await act(async () => { done = ctx.unpinSite('a'); void ctx.unpinSite('a') })
    expect(m.unpin).toHaveBeenCalledTimes(1)
    await act(async () => { u.resolve({ ok: true, pinned: ['b'] }); await done })
  })
})

describe('pins changed elsewhere', () => {
  it('re-reads while open', async () => {
    fallback = [site('a')]
    setup()
    await setOpen(true); await flush()
    fallback = [site('a'), site('b')]
    await act(async () => { dispatchPinsChanged({ id: 'b', pinned: true }) })
    await flush()
    expect(m.get).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('a,b')
  })

  it('an unpin elsewhere drops the row from the cache immediately', async () => {
    fallback = [site('a'), site('b')]
    setup()
    await setOpen(true); await flush()
    const d = queueRead() // the re-read stays in flight
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    expect(shown()).toBe('b')
    await act(async () => { d.resolve([site('b')]) })
    expect(shown()).toBe('b')
  })

  it('while closed it does not read, and the next open reads fresh', async () => {
    fallback = [site('a')]
    setup()
    await setOpen(true); await flush()
    await setOpen(false)
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush()
    expect(m.get).toHaveBeenCalledTimes(1)
    expect(shown()).toBe('empty')
    fallback = [site('c')]
    await setOpen(true); await flush()
    expect(m.get).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('c')
  })
})
