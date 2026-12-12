/**
 * @vitest-environment jsdom
 */
// lib/offline/__tests__/use-session-owner.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { useEffect, useState } from 'react'
import type { LocalSession } from '@/lib/offline/local-session'

const session = vi.hoisted(() => ({ current: { kind: 'unknown' } as LocalSession, reads: 0 }))
vi.mock('@/lib/offline/local-session', () => ({
  localSessionUser: () => {
    session.reads += 1
    return session.current
  },
}))

const sid = vi.hoisted(() => ({ current: null as string | null }))
vi.mock('@/lib/offline/session-cookie', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/offline/session-cookie')>()),
  localSessionId: () => sid.current,
}))

import {
  CONFIRM_DELAY_MS,
  RECHECK_MS,
  useSessionOwner,
  useSessionOwnerState,
} from '@/lib/offline/use-session-owner'
import {
  latchDuringSignOut,
  resetSignedOutLatchForTests,
  sendNotice,
} from '@/lib/offline/notices'

const A: LocalSession = { kind: 'user', id: 'u-a' }
const B: LocalSession = { kind: 'user', id: 'u-b' }
const UNKNOWN: LocalSession = { kind: 'unknown' }
const OUT: LocalSession = { kind: 'signed-out' }

function setSession(s: LocalSession) {
  session.current = s
}
function setVisibility(v: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
}
/** Re-check by the `focus` trigger. */
async function recheck() {
  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })
}
async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
}

let childMounts = 0
let childRenders = 0
let gateRenders = 0
function Child() {
  const [n, setN] = useState(0)
  childRenders += 1
  useEffect(() => {
    childMounts += 1
  }, [])
  return (
    <button data-testid="child" onClick={() => setN((v) => v + 1)}>
      count {n}
    </button>
  )
}
function Gate({ owner }: { owner: string | null }) {
  const state = useSessionOwnerState(owner)
  gateRenders += 1
  if (state === 'pending' || state === 'closed') return null
  return (
    <div data-testid="wrap" data-state={state} hidden={state === 'covered'}>
      <Child />
    </div>
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  session.reads = 0
  sid.current = null
  setSession(UNKNOWN)
  setVisibility('visible')
  resetSignedOutLatchForTests()
  childMounts = childRenders = gateRenders = 0
})
afterEach(() => {
  vi.useRealTimers()
  resetSignedOutLatchForTests()
  delete (document as unknown as Record<string, unknown>).visibilityState
})

describe('useSessionOwner: admission', () => {
  it('admits when cookie names owner; closed for another user, unknown, signed-out', async () => {
    setSession(A)
    expect(renderHook(() => useSessionOwner('u-a')).result.current).toBe(true)
    for (const s of [B, UNKNOWN, OUT]) {
      setSession(s)
      expect(renderHook(() => useSessionOwner('u-a')).result.current).toBe(false)
    }
  })

  it('null and undefined owner are never admitted', async () => {
    setSession(A)
    expect(renderHook(() => useSessionOwner(null)).result.current).toBe(false)
    expect(renderHook(() => useSessionOwner(undefined)).result.current).toBe(false)
  })

  it('an owner change re-evaluates for the new owner, never showing the old one', async () => {
    setSession(A)
    const seen: Array<[string, string]> = []
    const { result, rerender } = renderHook(
      ({ o }) => {
        const st = useSessionOwnerState(o)
        seen.push([o, st])
        return st
      },
      { initialProps: { o: 'u-a' } },
    )
    expect(result.current).toBe('open')
    rerender({ o: 'u-b' })
    expect(result.current).toBe('closed')
    expect(seen.filter(([o, st]) => o === 'u-b' && st !== 'pending' && st !== 'closed')).toEqual([])
  })
})

describe('useSessionOwnerState: the four states (Fable F5)', () => {
  it('server snapshot is pending', async () => {
    setSession(A)
    function Probe() {
      return <span>{useSessionOwnerState('u-a')}</span>
    }
    expect(renderToString(<Probe />)).toContain('pending')
    expect(session.reads).toBe(0) // no cookie read on the server render
  })

  it('first render before any read is pending (no cookie read during render)', async () => {
    setSession(A)
    const seen: string[] = []
    function Probe() {
      const s = useSessionOwnerState('u-a')
      seen.push(s)
      return null
    }
    render(<Probe />)
    expect(seen[0]).toBe('pending')
    expect(seen[seen.length - 1]).toBe('open')
  })

  it('initial non-match (B or unknown): closed at once, never covered', async () => {
    for (const s of [B, UNKNOWN, OUT]) {
      setSession(s)
      const seen: string[] = []
      function Probe() {
        const st = useSessionOwnerState('u-a')
        seen.push(st)
        return null
      }
      const { unmount } = render(<Probe />)
      expect(seen).not.toContain('covered')
      expect(seen).not.toContain('open')
      expect(seen[seen.length - 1]).toBe('closed')
      await advance(CONFIRM_DELAY_MS * 3)
      expect(seen[seen.length - 1]).toBe('closed')
      unmount()
    }
  })

  it('initial unknown then a matching read on a later trigger: opens', async () => {
    setSession(UNKNOWN)
    const { result } = renderHook(() => useSessionOwnerState('u-a'))
    expect(result.current).toBe('closed')
    setSession(A)
    await recheck()
    expect(result.current).toBe('open')
  })

  it('open, then one unknown read then a matching read: content covered then restored; component state intact', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    fireEvent.click(screen.getByTestId('child'))
    expect(screen.getByTestId('child').textContent).toBe('count 1')
    setSession(UNKNOWN)
    await recheck()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('covered')
    expect(screen.getByTestId('wrap').hidden).toBe(true)
    setSession(A)
    await recheck()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
    expect(screen.getByTestId('child').textContent).toBe('count 1') // same instance
    expect(childMounts).toBe(1)
    await advance(CONFIRM_DELAY_MS * 3)
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open') // the pending confirm was cancelled
  })

  it('open, then two non-matching reads: unmounted', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    setSession(UNKNOWN)
    await recheck()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('covered')
    await advance(CONFIRM_DELAY_MS - 1)
    expect(screen.queryByTestId('wrap')).not.toBeNull() // still only covered
    await advance(1)
    expect(screen.queryByTestId('wrap')).toBeNull()
  })

  it('covered, and the confirm read matches again (a torn rewrite settled): restored, not closed', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    setSession(UNKNOWN)
    await recheck()
    setSession(A)
    await advance(CONFIRM_DELAY_MS)
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
    expect(childMounts).toBe(1)
  })

  it('the confirm delay is a read, not a clock: a non-match for another user closes the same way', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    setSession(B)
    await recheck()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('covered')
    await advance(CONFIRM_DELAY_MS)
    expect(screen.queryByTestId('wrap')).toBeNull()
  })
})

describe('useSessionOwner: no churn (AT9)', () => {
  it('ten re-checks with an unchanged cookie, deny and revision notices: returns the same value and never re-renders the subtree', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    const gates = gateRenders
    const childs = childRenders
    for (let i = 0; i < 10; i++) await recheck()
    await act(async () => {
      sendNotice({ kind: 'deny', resource: 'identity', etag: 'e' })
      sendNotice({ kind: 'revision', resource: 'identity', n: 2 })
    })
    await advance(RECHECK_MS * 2)
    expect(gateRenders).toBe(gates)
    expect(childRenders).toBe(childs)
    expect(childMounts).toBe(1)
  })
})

describe('useSessionOwner: sign-out latch (AT5, Fable F8)', () => {
  it('signing-out notice closes at once and STAYS closed across re-checks while the cookie still names the owner', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    })
    expect(screen.queryByTestId('wrap')).toBeNull() // closed, not merely covered
    for (let i = 0; i < 3; i++) await recheck()
    await advance(RECHECK_MS * 2)
    expect(screen.queryByTestId('wrap')).toBeNull()
  })

  it('opens again only after the cookie is observed signed-out, then the owner again', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    })
    setSession(OUT)
    await recheck()
    expect(screen.queryByTestId('wrap')).toBeNull()
    setSession(A)
    await recheck()
    expect(screen.queryByTestId('wrap')).not.toBeNull()
  })

  it('opens again when the cookie is another user, then the owner again', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    })
    setSession(B)
    await recheck()
    setSession(A)
    await recheck()
    expect(screen.queryByTestId('wrap')).not.toBeNull()
  })

  it('a remount alone does NOT reopen', async () => {
    setSession(A)
    const first = render(<Gate owner="u-a" />)
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    })
    first.unmount()
    render(<Gate owner="u-a" />)
    expect(screen.queryByTestId('wrap')).toBeNull()
    await recheck()
    expect(screen.queryByTestId('wrap')).toBeNull()
  })

  it('a failed sign-out (the action rejects) releases the latch and the gate reopens', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    await act(async () => {
      await latchDuringSignOut('u-a', async () => {
        throw new Error('lie-fi')
      }).catch(() => undefined)
    })
    expect(screen.queryByTestId('wrap')).not.toBeNull()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
  })

  it('a sign-out that FAILED in another tab (sign-out-cancelled notice) reopens this tab (R1-B3)', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    })
    expect(screen.queryByTestId('wrap')).toBeNull()
    await act(async () => {
      sendNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' })
    })
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
  })

  it('the same account signed in again (new session) reopens a tab that missed the signed-out interval (R1-F1)', async () => {
    setSession(A)
    sid.current = 's1'
    render(<Gate owner="u-a" />)
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1', attemptId: 'a1' })
    })
    expect(screen.queryByTestId('wrap')).toBeNull()
    await recheck() // same session, cookie still names u-a: stays closed
    expect(screen.queryByTestId('wrap')).toBeNull()
    sid.current = 's2' // u-a signed in again elsewhere; this tab never saw the cookie empty
    await recheck()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
  })

  it('a stale signing-out notice (an older session) leaves an open form open and mounted once (R6-F1)', async () => {
    setSession(A)
    sid.current = 's2'
    render(<Gate owner="u-a" />)
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1', attemptId: 'a-old' })
    })
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
    await recheck()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
    expect(childMounts).toBe(1)
    // A notice for the CURRENT session still closes it.
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's2', attemptId: 'a-now' })
    })
    expect(screen.queryByTestId('wrap')).toBeNull()
  })

  it('a signing-out notice for another user does not close this owner', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    await act(async () => {
      sendNotice({ kind: 'signing-out', userId: 'u-b', attemptId: 'a1' })
    })
    await recheck()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('open')
  })

  it('without any notice: closes on the re-checks once the cookie is gone (covered, then closed)', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    setSession(OUT)
    await recheck()
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('covered')
    await advance(CONFIRM_DELAY_MS)
    expect(screen.queryByTestId('wrap')).toBeNull()
  })
})

describe('useSessionOwner: triggers', () => {
  it('re-evaluates on visibilitychange(visible), pageshow, focus and the 30 s timer, and not while hidden', async () => {
    setSession(A)
    renderHook(() => useSessionOwner('u-a'))
    const reads = () => session.reads
    let before = reads()
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(reads()).toBeGreaterThan(before)
    before = reads()
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'))
    })
    expect(reads()).toBeGreaterThan(before)
    before = reads()
    await recheck()
    expect(reads()).toBeGreaterThan(before)
    before = reads()
    await advance(RECHECK_MS)
    expect(reads()).toBeGreaterThan(before)

    setVisibility('hidden')
    before = reads()
    await advance(RECHECK_MS * 3)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(reads()).toBe(before)
  })

  it('pageshow with persisted=true after the cookie changed to B -> covered immediately, closed after the confirm delay', async () => {
    setSession(A)
    render(<Gate owner="u-a" />)
    setSession(B)
    await act(async () => {
      const e = new Event('pageshow') as Event & { persisted: boolean }
      Object.defineProperty(e, 'persisted', { value: true })
      window.dispatchEvent(e)
    })
    expect(screen.getByTestId('wrap').getAttribute('data-state')).toBe('covered')
    await advance(CONFIRM_DELAY_MS)
    expect(screen.queryByTestId('wrap')).toBeNull()
  })

  it('stops listening and timing after unmount', async () => {
    setSession(A)
    const { unmount } = renderHook(() => useSessionOwner('u-a'))
    unmount()
    const before = session.reads
    await recheck()
    await advance(RECHECK_MS * 2)
    expect(session.reads).toBe(before)
  })
})
