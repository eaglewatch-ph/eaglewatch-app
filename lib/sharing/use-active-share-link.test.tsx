import { Suspense, startTransition, use, useLayoutEffect, useState } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, renderHook, act, waitFor, screen } from '@testing-library/react'
import { useActiveShareLink, type DialogLink } from './use-active-share-link'
import { ACTIVE_LOOKUP_FAILED } from './share-token'

const L1: DialogLink = { token: 't1', url: 'https://x/s/1', expires_at: '2026-10-12T00:00:00Z', last_seen_at: null }
const LINK: DialogLink = { token: 't1', url: 'https://x/t1', expires_at: '2026-10-20T15:59:59.999Z', last_seen_at: null }
const L2: DialogLink = { token: 't2', url: 'https://x/s/2', expires_at: '2026-10-13T00:00:00Z', last_seen_at: null }

function deferred<T>() { let resolve!: (v: T) => void; let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }

// Records the status of every COMMITTED render (layout effects run on commit,
// before paint). A render React discards for a render-phase setState is never
// painted, so it must not count: only committed output can flash a stale link.
function useTrack(open: boolean, key: string, load: Parameters<typeof useActiveShareLink>[2], seen: string[]) {
  const r = useActiveShareLink(open, key, load)
  const status = r.state.status
  useLayoutEffect(() => { seen.push(status) })
  return r
}

describe('useActiveShareLink', () => {
  afterEach(() => { vi.restoreAllMocks() })
  it('is loading (not settled) until the lookup resolves, then present', async () => {
    const d = deferred<{ ok: true; data: DialogLink | null }>()
    const { result } = renderHook(() => useActiveShareLink(true, 'ci:1', () => d.promise))
    expect(result.current.state).toEqual({ status: 'loading' })
    expect(result.current.settled).toBe(false)
    await act(async () => { d.resolve({ ok: true, data: L1 }) })
    expect(result.current.state).toEqual({ status: 'present', link: L1 })
    expect(result.current.settled).toBe(true)
  })
  it('a null result is absent', async () => {
    const { result } = renderHook(() => useActiveShareLink(true, 'ci:1', async () => ({ ok: true as const, data: null })))
    await waitFor(() => expect(result.current.state).toEqual({ status: 'absent' }))
  })
  it('an ok:false result is an error, never "no link"', async () => {
    const { result } = renderHook(() => useActiveShareLink(true, 'ci:1', async () => ({ ok: false as const, error: 'Forbidden' })))
    await waitFor(() => expect(result.current.state).toEqual({ status: 'error', error: 'Forbidden' }))
    expect(result.current.settled).toBe(false)
  })
  it('a rejected lookup is an error (no unhandled rejection)', async () => {
    const { result } = renderHook(() => useActiveShareLink(true, 'ci:1', () => Promise.reject(new Error('net'))))
    await waitFor(() => expect(result.current.state).toEqual({ status: 'error', error: ACTIVE_LOOKUP_FAILED }))
  })
  it('a late lookup does not overwrite a link set by a mutation', async () => {
    const d = deferred<{ ok: true; data: DialogLink | null }>()
    const { result } = renderHook(() => useActiveShareLink(true, 'ci:1', () => d.promise))
    await act(async () => { result.current.setLink(L2) })
    await act(async () => { d.resolve({ ok: true, data: L1 }) })
    expect(result.current.state).toEqual({ status: 'present', link: L2 })
  })
  it('retry reloads after an error', async () => {
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'boom' })
      .mockResolvedValueOnce({ ok: true, data: L1 })
    const { result } = renderHook(() => useActiveShareLink(true, 'ci:1', load))
    await waitFor(() => expect(result.current.state.status).toBe('error'))
    await act(async () => { result.current.retry() })
    await waitFor(() => expect(result.current.state).toEqual({ status: 'present', link: L1 }))
  })
  it('reloads when the resource changes', async () => {
    const load = vi.fn().mockResolvedValue({ ok: true, data: null })
    const { rerender } = renderHook(({ k }) => useActiveShareLink(true, k, load), { initialProps: { k: 'ci:1' } })
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
    rerender({ k: 'ci:2' })
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
  })
  it('does not load while closed', () => {
    const load = vi.fn()
    renderHook(() => useActiveShareLink(false, 'ci:1', load))
    expect(load).not.toHaveBeenCalled()
  })

  it('reopen: no render after open→false→true paints the old link', async () => {
    const seen: string[] = []
    const load = vi.fn().mockResolvedValue({ ok: true, data: LINK })
    const { result, rerender } = renderHook(({ open, key }) => useTrack(open, key, load, seen), { initialProps: { open: true, key: 'a' } })
    await waitFor(() => expect(result.current.state.status).toBe('present'))
    rerender({ open: false, key: 'a' })
    const d = deferred<{ ok: true; data: DialogLink | null }>()
    load.mockReturnValueOnce(d.promise)
    const mark = seen.length
    rerender({ open: true, key: 'a' })
    expect(seen.slice(mark)).not.toContain('present')  // the reopen render must not return the old link
    expect(result.current.settled).toBe(false)
    await act(async () => d.resolve({ ok: true, data: null }))
    expect(result.current.state).toEqual({ status: 'absent' })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it("resource change: no render for the new key paints the old key's link", async () => {
    const seen: string[] = []
    const load = vi.fn().mockResolvedValue({ ok: true, data: LINK })
    const { rerender } = renderHook(({ key }) => useTrack(true, key, load, seen), { initialProps: { key: 'a' } })
    await waitFor(() => expect(seen.at(-1)).toBe('present'))
    load.mockReturnValueOnce(new Promise(() => {}))
    const mark = seen.length
    rerender({ key: 'b' })
    expect(seen.slice(mark)).not.toContain('present')  // no frame for the new key may paint the old key's link
    expect(seen.at(-1)).toBe('loading')
  })

  it('retry: no render after Retry still shows the error', async () => {
    const seen: string[] = []
    const load = vi.fn().mockResolvedValueOnce({ ok: false, error: 'boom' }).mockReturnValueOnce(new Promise(() => {}))
    const { result } = renderHook(() => useTrack(true, 'a', load, seen))
    await waitFor(() => expect(seen.at(-1)).toBe('error'))
    const mark = seen.length
    await act(async () => { result.current.retry() })
    expect(seen.slice(mark)).not.toContain('error')
  })

  it('a fresh inline load closure on every render loads exactly once', async () => {
    let calls = 0
    const { result, rerender } = renderHook(() =>
      useActiveShareLink(true, 'a', () => { calls++; return Promise.resolve({ ok: true as const, data: null }) }))
    await waitFor(() => expect(result.current.state.status).toBe('absent'))
    rerender(); rerender(); rerender()
    expect(calls).toBe(1)
  })

  it('setLink while in error → present and settled; a later stale lookup cannot overwrite it', async () => {
    const d = deferred<{ ok: true; data: DialogLink | null }>()
    const load = vi.fn().mockResolvedValueOnce({ ok: false, error: 'boom' }).mockReturnValueOnce(d.promise)
    const { result } = renderHook(() => useActiveShareLink(true, 'a', load))
    await waitFor(() => expect(result.current.state.status).toBe('error'))
    await act(async () => { result.current.retry() })
    expect(result.current.state).toEqual({ status: 'loading' })
    await act(async () => { result.current.setLink(LINK) })
    expect(result.current.state).toEqual({ status: 'present', link: LINK })
    expect(result.current.settled).toBe(true)
    await act(async () => d.resolve({ ok: true, data: null }))
    expect(result.current.state).toEqual({ status: 'present', link: LINK })
  })

  it('setLink(null) is settled (absent)', async () => {
    const load = vi.fn().mockResolvedValue({ ok: true, data: LINK })
    const { result } = renderHook(() => useActiveShareLink(true, 'a', load))
    await waitFor(() => expect(result.current.state.status).toBe('present'))
    await act(async () => { result.current.setLink(null) })
    expect(result.current.state).toEqual({ status: 'absent' })
    expect(result.current.settled).toBe(true)
  })
  it('close mid-lookup then reopen: the late result of the first lookup is discarded', async () => {
    const first = deferred<{ ok: true; data: DialogLink | null }>()
    const second = deferred<{ ok: true; data: DialogLink | null }>()
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { result, rerender } = renderHook(({ open }) => useActiveShareLink(open, 'a', load), { initialProps: { open: true } })
    rerender({ open: false })
    rerender({ open: true })
    expect(load).toHaveBeenCalledTimes(2)
    await act(async () => first.resolve({ ok: true, data: L1 }))   // stale: from the closed session
    expect(result.current.state).toEqual({ status: 'loading' })
    expect(result.current.settled).toBe(false)
    await act(async () => second.resolve({ ok: true, data: L2 }))
    expect(result.current.state).toEqual({ status: 'present', link: L2 })
  })

  it('close mid-lookup: the late result never lands while closed, and reopening starts from loading', async () => {
    const first = deferred<{ ok: true; data: DialogLink | null }>()
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(new Promise(() => {}))
    const { result, rerender } = renderHook(({ open }) => useActiveShareLink(open, 'a', load), { initialProps: { open: true } })
    rerender({ open: false })
    await act(async () => first.resolve({ ok: true, data: L1 }))
    expect(result.current.state).toEqual({ status: 'loading' })
    rerender({ open: true })
    expect(result.current.state).toEqual({ status: 'loading' })
  })

  it('unmount mid-lookup: a late result or rejection sets no state (no act warning, no console.error)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ok = deferred<{ ok: true; data: DialogLink | null }>()
    renderHook(() => useActiveShareLink(true, 'a', () => ok.promise)).unmount()
    await act(async () => ok.resolve({ ok: true, data: L1 }))
    const rej = deferred<{ ok: true; data: DialogLink | null }>()
    renderHook(() => useActiveShareLink(true, 'b', () => rej.promise)).unmount()
    await act(async () => rej.reject(new Error('net')))
    expect(errSpy).not.toHaveBeenCalled()
  })

  it('setLink while closed is shown for that session; reopening discards it and reloads', async () => {
    const load = vi.fn().mockResolvedValue({ ok: true, data: null })
    const { result, rerender } = renderHook(({ open }) => useActiveShareLink(open, 'a', load), { initialProps: { open: false } })
    expect(load).not.toHaveBeenCalled()
    await act(async () => { result.current.setLink(LINK) })
    expect(result.current.state).toEqual({ status: 'present', link: LINK })
    expect(result.current.settled).toBe(true)
    rerender({ open: true })
    expect(result.current.state).toEqual({ status: 'loading' })   // new open-session: never the link set while closed
    await waitFor(() => expect(result.current.state).toEqual({ status: 'absent' }))
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('setLink after an abandoned (suspended, never committed) render stores under the COMMITTED key', async () => {
    // A transition that suspends renders the new key but never commits it. The
    // key setLink stores under must stay the committed one, or the link is keyed
    // for a render that never happened and the visible tree reads loading.
    const never = new Promise<void>(() => {})
    let setK!: (k: string) => void
    let setLinkFn!: (l: DialogLink | null) => void
    const load = () => new Promise<never>(() => {})
    function Probe({ k }: { k: string }) {
      const r = useActiveShareLink(true, k, load)
      useLayoutEffect(() => { setLinkFn = r.setLink })
      if (k === 'b') use(never)   // suspend only the new key
      return <span data-testid="s">{r.state.status}</span>
    }
    function App() { const [k, set] = useState('a'); setK = set; return <Suspense fallback="fb"><Probe k={k} /></Suspense> }
    render(<App />)
    expect(screen.getByTestId('s')).toHaveTextContent('loading')
    await act(async () => { startTransition(() => setK('b')) })   // suspends: the old tree stays committed
    expect(screen.getByTestId('s')).toHaveTextContent('loading')
    await act(async () => { setLinkFn(LINK) })
    expect(screen.getByTestId('s')).toHaveTextContent('present')
  })
})
