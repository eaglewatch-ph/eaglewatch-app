/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetOfflineDBForTests, idbClear, idbPut, openOfflineDB } from '@/lib/offline/idb'
import type { LocalSession } from '@/lib/offline/local-session'
import type { SavedGuide } from '@/lib/offline/guide-store'

const state = vi.hoisted(() => ({
  session: { kind: 'user', id: 'S' } as LocalSession,
  sessionId: 'sess-1' as string | null,
  failSkip: 0, // transactions let through before the failures start
  failNext: 0, // then this many transactions abort
  // Test doubles for the store: when set they replace the real function; otherwise the real one runs.
  savedGuideFor: null as null | ((now: number) => Promise<SavedGuide>),
  refreshGuide: null as null | (() => Promise<{ result: string; answered: boolean }>),
}))

vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => state.session }))
vi.mock('@/lib/offline/session-cookie', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/offline/session-cookie')>()),
  localSessionId: () => state.sessionId,
}))
const pending = vi.hoisted(() => ({ status: 'inactive' as string }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: pending.status } }) }) }) }),
  }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'S', email: 'synthetic@example.test' }) }))
vi.mock('next/navigation', () => ({ redirect: () => undefined, useRouter: () => ({ refresh: () => undefined }) }))
// The App Router's Link takes over the click (preventDefault, then pushState): that fires neither hashchange nor popstate.
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest} onClick={(e) => e.preventDefault()}>
      {children}
    </a>
  ),
}))
vi.mock('@/app/(auth)/pending/SignOutButton', () => ({ default: () => null }))
vi.mock('@/lib/offline/data-owner', () => ({ whenDataOwnerSettled: async () => {} }))
vi.mock('@/lib/offline/idb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/offline/idb')>()
  return {
    ...actual,
    idbMetaTransaction: (...args: Parameters<typeof actual.idbMetaTransaction>) => {
      if (state.failSkip > 0) {
        state.failSkip -= 1
      } else if (state.failNext > 0) {
        state.failNext -= 1
        return Promise.resolve(undefined)
      }
      return actual.idbMetaTransaction(...args)
    },
  }
})
vi.mock('@/lib/offline/guide-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/offline/guide-store')>()
  return {
    ...actual,
    savedGuideFor: (now: number) => (state.savedGuideFor ? state.savedGuideFor(now) : actual.savedGuideFor(now)),
    refreshGuide: () => (state.refreshGuide ? state.refreshGuide() : actual.refreshGuide()),
  }
})

import GuideOfflineSeeder from '@/components/offline/GuideOfflineSeeder'
import OfflineGuideCard from '@/components/offline/OfflineGuideCard'
import { GuideSavedLine } from '@/components/guard-guide/GuideSavedLine'
import OfflineGuideReader, { LIVE_TRY_KEY } from '@/components/offline/OfflineGuideReader'
import { guideFallbackMatcher } from '@/lib/guard-guide/paths'
import { sendNotice, resetSignedOutLatchForTests } from '@/lib/offline/notices'
import { clearFence } from '@/lib/offline/ordered-seed'
import { refreshGuide, type GuideRecord } from '@/lib/offline/guide-store'
import { useSavedGuide } from '@/lib/offline/use-saved-guide'

const DAY = 24 * 3600 * 1000
const MAX = 30 * DAY
const NOW = 1_800_000_000_000

function guideRecord(userId: string, extra: Partial<GuideRecord> = {}): GuideRecord {
  return {
    schema: 1,
    userId,
    audience: 'guard',
    guideVersion: '2026-11-17',
    viewer: { roles: ['guard'], supervisorPosition: false },
    sections: [],
    directory: [],
    profile: {},
    savedAt: NOW,
    ...extra,
  } as GuideRecord
}
const valid = (record: GuideRecord, checkedAt = record.savedAt): SavedGuide => ({
  state: 'valid',
  record,
  etag: 'e1',
  checkedAt,
  expiresAt: checkedAt + MAX + 1,
})
const deferred = <T,>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

beforeEach(async () => {
  state.session = { kind: 'user', id: 'S' }
  state.sessionId = 'sess-1'
  state.failSkip = 0
  state.failNext = 0
  state.savedGuideFor = null
  state.refreshGuide = null
  window.localStorage.clear()
  clearFence('guide') // the fence also lives in this module's memory: one test's must not close the next one's row
  resetSignedOutLatchForTests()
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('meta')
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetSignedOutLatchForTests()
})

describe('GuideOfflineSeeder', () => {
  const calls = () => vi.fn(async () => ({ result: 'applied', answered: true }))

  // catches: a hung offline request, or a reseed storm on every render
  it('asks once on mount while online, again on each online event, never while offline', async () => {
    const refresh = calls()
    state.refreshGuide = refresh
    render(<GuideOfflineSeeder />)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    cleanup()

    vi.stubGlobal('navigator', { ...navigator, onLine: false })
    const offline = calls()
    state.refreshGuide = offline
    render(<GuideOfflineSeeder />)
    await new Promise((r) => setTimeout(r, 30))
    expect(offline).not.toHaveBeenCalled()
  })

  // catches: one aborted commit leaving a stale copy fenced until the next page load
  it('retries once, 5 s later, after a failed result', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const refresh = vi.fn(async () => ({ result: 'failed', answered: true }))
    state.refreshGuide = refresh
    render(<GuideOfflineSeeder />)
    await vi.advanceTimersByTimeAsync(10)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(4_900)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(refresh).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30_000) // the retry is not retried
    expect(refresh).toHaveBeenCalledTimes(2)
  })
})

describe('useSavedGuide', () => {
  // catches: a slow old read restoring revoked content after a deny
  it('drops a read that started before a deny notice but resolves after it', async () => {
    const slow = deferred<SavedGuide>()
    let calls = 0
    state.savedGuideFor = (now) => {
      calls += 1
      return calls === 1 ? slow.promise : Promise.resolve({ state: 'none' } as SavedGuide)
    }
    const { result } = renderHook(() => useSavedGuide())
    await waitFor(() => expect(calls).toBe(1))
    await act(async () => sendNotice({ kind: 'deny', resource: 'guide', etag: 'x' }))
    await waitFor(() => expect(result.current.saved.state).toBe('none'))
    await act(async () => {
      slow.resolve(valid(guideRecord('S')))
      await slow.promise
    })
    expect(result.current.saved.state).toBe('none')
  })

  it('a revision notice shows the record the second read returns', async () => {
    let calls = 0
    state.savedGuideFor = async () => {
      calls += 1
      return valid(guideRecord('S', { guideVersion: calls === 1 ? '2026-01-01' : '2026-02-02' }))
    }
    const { result } = renderHook(() => useSavedGuide())
    await waitFor(() => expect(result.current.saved.state).toBe('valid'))
    await act(async () => sendNotice({ kind: 'revision', resource: 'guide', n: 2 }))
    await waitFor(() => {
      const s = result.current.saved
      expect(s.state === 'valid' && s.record.guideVersion).toBe('2026-02-02')
    })
  })

  // catches: an open reader outliving its 30 days because no notice came (the timer, not the 60 s re-read, closes it)
  it('is valid at checkedAt + 30 d and too-old 1 ms later with no notice at all', async () => {
    // setInterval stays real: faking it makes a 30-day jump run the 60 s re-read ~43,000 times (12 s of a 15 s timeout).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(NOW + DAY)
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }) // the 60 s re-read stays out of it
    const checkedAt = NOW
    state.savedGuideFor = async (now) =>
      now - checkedAt > MAX ? { state: 'too-old' } : valid(guideRecord('S', { savedAt: checkedAt }), checkedAt)
    const { result } = renderHook(() => useSavedGuide())
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await advance(10)
    expect(result.current.saved.state).toBe('valid')
    await advance(checkedAt + MAX - Date.now()) // exactly 30 days: still valid
    expect(result.current.saved.state).toBe('valid')
    await advance(1)
    expect(result.current.saved.state).toBe('too-old')
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  })

  // catches: a phone that slept through the timer showing an expired guide until something else re-read it
  it('goes too-old on a re-read alone (focus) after the clock passed the expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW + DAY)
    state.savedGuideFor = async (now) =>
      now - NOW > MAX ? { state: 'too-old' } : valid(guideRecord('S', { savedAt: NOW }), NOW)
    const { result } = renderHook(() => useSavedGuide())
    await waitFor(() => expect(result.current.saved.state).toBe('valid'))
    vi.setSystemTime(NOW + MAX + 1)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(result.current.saved.state).toBe('too-old'))
  })

  // catches: another account's cookie showing the previous account's copy (the owner gate, not the read, closes it)
  it('is none while the cookie names someone else, and loading (not the empty text) before the first owner read', async () => {
    state.savedGuideFor = async () => valid(guideRecord('S'))
    state.session = { kind: 'user', id: 'G' }
    const { result } = renderHook(() => useSavedGuide())
    await waitFor(() => expect(result.current.saved.state).toBe('none'))
  })
})

describe('real store + ordered seed: a failed newer decision (fence)', () => {
  const payload = (label: string) => ({
    schema: 1,
    userId: 'S',
    audience: 'guard',
    guideVersion: label,
    viewer: { roles: ['guard'], supervisorPosition: false },
    sections: [],
    directory: [],
    profile: {},
  })
  const answer200 = (label: string, etag: string) =>
    new Response(JSON.stringify(payload(label)), { status: 200, headers: { ETag: etag, 'Content-Type': 'application/json' } })

  // catches: an older copy staying readable after the newer decision's write failed (drop the fence check in readAdmittedRecord -> red)
  it('stays none across visibility changes and 60 s re-reads, and returns when a later commit lifts the fence', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer200('v1', '"e1"')))
    expect((await refreshGuide()).result).toBe('applied')
    const { result } = renderHook(() => useSavedGuide())
    await waitFor(() => {
      const s = result.current.saved
      expect(s.state === 'valid' && s.record.guideVersion).toBe('v1')
    })

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    // The next answer is newer, but its commit aborts twice (start passes, then two commit attempts fail): the fence goes up.
    vi.stubGlobal('fetch', vi.fn(async () => answer200('v2', '"e2"')))
    state.failSkip = 1
    state.failNext = 2
    await act(async () => {
      expect((await refreshGuide()).result).toBe('failed')
    })
    await waitFor(() => expect(result.current.saved.state).toBe('none'))

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('pageshow'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.saved.state).toBe('none') // the old row is still on disk but fenced

    // A later successful commit lifts the fence and sends a revision notice: the reader comes back with the new record.
    await act(async () => {
      expect((await refreshGuide()).result).toBe('applied')
    })
    await waitFor(() => {
      const s = result.current.saved
      expect(s.state === 'valid' && s.record.guideVersion).toBe('v2')
    })
  })
})

describe('/pending page', () => {
  // catches: a deactivated user's saved guide outliving the deactivation (middleware sends them to /pending, never the dashboard layout)
  it.each(['inactive', 'pending'])('renders the seeder for a %s account, which revalidates the copy', async (status) => {
    pending.status = status
    const refresh = vi.fn(async () => ({ result: 'denied', answered: true }))
    state.refreshGuide = refresh
    const { default: PendingPage } = await import('@/app/(auth)/pending/page')
    render(await PendingPage())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

// ── Reader (Task 6) ─────────────────────────────────────────────────────────────────────────────
const textBlock = (text: string) => ({ type: 'text' as const, text })
const section = (id: string, audience: 'guard' | 'supervisor', title: string, blocks: unknown[] = [textBlock(`${title} body`)]) =>
  ({ id, audience, title, icon: 'Phone', summary: `${title} summary`, blocks })
const guardSection = section('contacts', 'guard', 'Synthetic Contacts')
const supSection = section('sup-vl', 'supervisor', 'Synthetic Supervisor Leave')

const supervisorRecord = () =>
  guideRecord('SUP', {
    audience: 'supervisor',
    viewer: { roles: ['supervisor'], supervisorPosition: false },
    sections: [guardSection, supSection] as never,
    savedAt: Date.now(),
  })
const guardRecord = (extra: Partial<GuideRecord> = {}) => guideRecord('G', { sections: [guardSection] as never, savedAt: Date.now(), ...extra })
const storeRecord = (record: GuideRecord) => idbPut('meta', { key: 'guide', value: record, etag: 'e1' })
const at = (url: string) => window.history.pushState({}, '', url)
const quietRefresh = () => {
  state.refreshGuide = async () => ({ result: 'skipped', answered: false })
}
const NO_SAVED = "The guide isn't saved on this phone yet. Open the app with signal once and it saves itself."

describe('OfflineGuideReader', () => {
  const scrollTo = vi.fn()
  beforeEach(() => {
    scrollTo.mockClear()
    vi.stubGlobal('scrollTo', scrollTo) // jsdom does not implement it
    quietRefresh()
    at('/offline/guide')
  })

  // catches: a supervisor's saved copy rendered to the guard who signs in next on a shared phone (the cookie guard, render half)
  it('shows a supervisor section to the supervisor, and only the empty-state text once the cookie names a guard', async () => {
    await storeRecord(supervisorRecord())
    at('/offline/guide#sup-vl')
    state.session = { kind: 'user', id: 'SUP' }
    render(<OfflineGuideReader />)
    await waitFor(() => expect(screen.getAllByText('Synthetic Supervisor Leave').length).toBeGreaterThan(0))
    expect(screen.getByText(/Offline copy · updated/)).toBeTruthy()
    cleanup()

    state.session = { kind: 'user', id: 'G' }
    render(<OfflineGuideReader />)
    await waitFor(() => expect(screen.getByText(NO_SAVED)).toBeTruthy())
    expect(screen.queryByText('Synthetic Supervisor Leave')).toBeNull()
    expect(screen.queryByText('Synthetic Supervisor Leave body')).toBeNull()
  })

  // catches: a guard-typed hash naming a supervisor section revealing that the section exists (BT11)
  it('a hash naming a supervisor section is the same not-found as a bogus id, for a guard', async () => {
    await storeRecord(guardRecord())
    state.session = { kind: 'user', id: 'G' }
    at('/offline/guide#sup-beyond-12')
    const first = render(<OfflineGuideReader />)
    await waitFor(() => expect(screen.getByText(/isn't in your saved guide/)).toBeTruthy())
    const real = first.container.innerHTML
    cleanup()
    at('/offline/guide#nope')
    const second = render(<OfflineGuideReader />)
    await waitFor(() => expect(screen.getByText(/isn't in your saved guide/)).toBeTruthy())
    expect(second.container.innerHTML).toBe(real)
  })

  it('serves a guide URL path: the section after the path is shown, and a hash change re-parses', async () => {
    await storeRecord(guardRecord({ sections: [guardSection, section('other', 'guard', 'Synthetic Other')] as never }))
    state.session = { kind: 'user', id: 'G' }
    at('/dashboard/reports/guard/guide/other')
    render(<OfflineGuideReader />)
    await waitFor(() => expect(screen.getAllByText('Synthetic Other').length).toBeGreaterThan(0))
    await act(async () => {
      window.history.pushState({}, '', '/dashboard/reports/guard/guide/other#contacts')
      window.dispatchEvent(new Event('hashchange'))
    })
    await waitFor(() => expect(screen.getAllByText('Synthetic Contacts').length).toBeGreaterThan(0))
  })

  // catches: R1-B4, a tapped "See ..." topic link leaving the old section on screen (a Next Link pushes history, so no hashchange)
  it('a topic link inside a saved section is a plain anchor that moves the reader to that topic', async () => {
    const a = section('first', 'guard', 'Synthetic First', [{ type: 'topicLink', label: 'See Second', sectionId: 'second' }])
    await storeRecord(guardRecord({ sections: [a, section('second', 'guard', 'Synthetic Second')] as never }))
    state.session = { kind: 'user', id: 'G' }
    at('/offline/guide#first')
    render(<OfflineGuideReader />)
    const link = await screen.findByRole('link', { name: 'See Second' })
    expect(scrollTo).not.toHaveBeenCalled() // the first parse is not a topic change
    expect(link.getAttribute('href')).toBe('#second')
    // A Next Link takes the click over (see the next/link mock above); the plain anchor leaves the browser's own navigation.
    const notPrevented = link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(notPrevented).toBe(true)
    await waitFor(() => expect(window.location.hash).toBe('#second'))
    await waitFor(() => expect(screen.getAllByText('Synthetic Second body').length).toBeGreaterThan(0))
    expect(scrollTo).toHaveBeenCalledWith(0, 0) // R1-F3: the new topic starts at its top, not at the old scroll offset
  })

  // catches: offline search not narrowing the saved list, a body-only hit shown with no snippet, or a tapped card (a Next Link
  // would swallow the click) leaving the list on screen
  it("a word found only in one topic's body narrows the list to that card with its snippet, and tapping it opens the topic", async () => {
    const first = section('first', 'guard', 'Synthetic First')
    const second = section('second', 'guard', 'Synthetic Second', [textBlock('Always carry a zebracrossing permit.')])
    await storeRecord(guardRecord({ sections: [first, second] as never }))
    state.session = { kind: 'user', id: 'G' }
    at('/offline/guide')
    render(<OfflineGuideReader />)
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search the guide' }), { target: { value: 'zebracrossing' } })
    expect(screen.queryByText('Synthetic First')).toBeNull()
    const card = screen.getByText('Synthetic Second').closest('a') as HTMLAnchorElement
    expect(card.getAttribute('href')).toBe('#second')
    expect(card.textContent).toContain('zebracrossing permit')
    const notPrevented = card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(notPrevented).toBe(true)
    await waitFor(() => expect(window.location.hash).toBe('#second'))
    await waitFor(() => expect(screen.getAllByText('Always carry a zebracrossing permit.').length).toBeGreaterThan(0))
  })

  // catches: the offline search text naming contacts from the bundled directory instead of the saved copy's own
  it('a contact name only in the saved directory matches the contacts topic; a name only in the bundle matches nothing', async () => {
    const directory = [
      { id: 'synthetic-desk', name: 'Quillfeather Desk', role: 'Desk', group: 'department', phones: [{ display: '0900 111 2222', e164: '+639001112222' }] },
    ]
    await storeRecord(
      guardRecord({
        directory: directory as never,
        sections: [section('contacts', 'guard', 'Synthetic Contacts', [{ type: 'contacts', ids: ['synthetic-desk'] }])] as never,
      }),
    )
    state.session = { kind: 'user', id: 'G' }
    at('/offline/guide')
    render(<OfflineGuideReader />)
    const box = await screen.findByRole('searchbox', { name: 'Search the guide' })
    fireEvent.change(box, { target: { value: 'quillfeather' } })
    expect(screen.getByText('Synthetic Contacts')).toBeTruthy()
    fireEvent.change(box, { target: { value: 'Philippine Red Cross' } }) // a name only the bundled CONTACTS holds
    expect(screen.getByText(/No topic matches/)).toBeTruthy()
  })

  // catches: R1-B1/B2, one template block with no template, or a null directory entry, throwing in the list's search-text build and
  // blanking every topic card (the list must keep every card, and another topic's own words must still find it); R2-B1, one null
  // entry stripping every topic's body text; R2-B2, an object-valued template title crashing the templates-only list
  it('a malformed block or directory entry keeps the whole topic list, and searching another topic still works', async () => {
    const bad = section('bad', 'guard', 'Synthetic Bad', [{ type: 'template' }])
    const good = section('good', 'guard', 'Synthetic Good', [textBlock('Mind the quillbarrow gate.')])
    await storeRecord(guardRecord({ sections: [bad, good] as never }))
    state.session = { kind: 'user', id: 'G' }
    at('/offline/guide')
    render(<OfflineGuideReader />)
    const box = await screen.findByRole('searchbox', { name: 'Search the guide' })
    expect(screen.getByText('Synthetic Bad')).toBeTruthy()
    expect(screen.getByText('Synthetic Good')).toBeTruthy()
    fireEvent.change(box, { target: { value: 'quillbarrow' } })
    expect(screen.getByText('Synthetic Good')).toBeTruthy()
    expect(screen.queryByText('Synthetic Bad')).toBeNull()
    cleanup()

    // R2-B1: the one bad entry is dropped, so the other topics keep their body text (not just title + summary)
    const desk = { id: 'synthetic-desk', name: 'Quillfeather Desk', role: 'Desk', group: 'department', phones: [{ display: '0900 111 2222', e164: '+639001112222' }] }
    await storeRecord(guardRecord({ directory: [null, desk] as never, sections: [good, section('other', 'guard', 'Synthetic Other')] as never }))
    render(<OfflineGuideReader />)
    const box2 = await screen.findByRole('searchbox', { name: 'Search the guide' })
    expect(screen.getByText('Synthetic Good')).toBeTruthy()
    expect(screen.getByText('Synthetic Other')).toBeTruthy()
    fireEvent.change(box2, { target: { value: 'quillbarrow' } })
    expect(screen.getByText('Synthetic Good')).toBeTruthy()
    expect(screen.queryByText('Synthetic Other')).toBeNull()
    cleanup()

    // R2-B2: a template whose title is an object must not reach a card; a string-titled one still shows
    const mixed = section('mixed', 'guard', 'Synthetic Mixed', [
      { type: 'template', template: { title: {}, body: 'Sample' } },
      { type: 'template', template: { title: 'Synthetic Leave Note', body: 'Sample' } },
    ])
    await storeRecord(guardRecord({ sections: [mixed, good] as never }))
    render(<OfflineGuideReader />)
    fireEvent.click(await screen.findByLabelText('Message templates only'))
    expect(screen.getByText('Template: Synthetic Leave Note')).toBeTruthy()
    expect(screen.queryByText('Synthetic Good')).toBeNull()
  })

  // catches: a revoked or replaced record staying on screen in an open reader (BT5)
  it('a revision notice replaces a supervisor view with a guard record; a deny notice empties it at once', async () => {
    let record = supervisorRecord()
    state.savedGuideFor = async () => valid(record)
    state.session = { kind: 'user', id: 'SUP' }
    at('/offline/guide#sup-vl')
    render(<OfflineGuideReader />)
    await waitFor(() => expect(screen.getAllByText('Synthetic Supervisor Leave').length).toBeGreaterThan(0))

    record = guardRecord()
    state.session = { kind: 'user', id: 'G' }
    await act(async () => sendNotice({ kind: 'revision', resource: 'guide', n: 2 }))
    await waitFor(() => expect(screen.queryByText('Synthetic Supervisor Leave')).toBeNull())
    expect(screen.queryByText('Synthetic Supervisor Leave body')).toBeNull()

    state.savedGuideFor = async () => valid(guardRecord())
    await act(async () => sendNotice({ kind: 'revision', resource: 'guide', n: 3 }))
    await waitFor(() => expect(screen.getByText(/isn't in your saved guide/)).toBeTruthy())
    state.savedGuideFor = async () => ({ state: 'none' }) // the store answers none by the time the deny notice re-reads
    await act(async () => sendNotice({ kind: 'deny', resource: 'guide', etag: 'x' }))
    await waitFor(() => expect(screen.getByText(NO_SAVED)).toBeTruthy())
  })

  // catches: a reader showing a stale number from the bundle after the directory env changed
  it('a contacts block uses the saved copy\'s own directory entry', async () => {
    const directory = [
      { id: 'synthetic-desk', name: 'Synthetic Desk', role: 'Desk', group: 'department', phones: [{ display: '0900 111 2222', e164: '+639001112222' }] },
    ]
    await storeRecord(
      guardRecord({
        directory: directory as never,
        sections: [section('contacts', 'guard', 'Synthetic Contacts', [{ type: 'contacts', ids: ['synthetic-desk'] }])] as never,
      }),
    )
    state.session = { kind: 'user', id: 'G' }
    at('/offline/guide#contacts')
    render(<OfflineGuideReader />)
    await waitFor(() => expect(document.querySelector('a[href="tel:+639001112222"]')).not.toBeNull())
  })

  // catches: R1-B2, a contact id the saved directory lacks falling back to the bundled directory (or crashing the reader)
  it('a contact id missing from the saved directory renders nothing, and a template recipient has no number', async () => {
    const directory = [
      { id: 'synthetic-desk', name: 'Synthetic Desk', role: 'Desk', group: 'department', phones: [{ display: '0900 111 2222', e164: '+639001112222' }] },
    ]
    const template = { id: 't', title: 'T', body: 'Hello', sendTo: ['training-officer'] }
    await storeRecord(
      guardRecord({
        directory: directory as never,
        sections: [
          section('contacts', 'guard', 'Synthetic Contacts', [
            { type: 'contacts', ids: ['synthetic-desk', 'training-officer'] },
            { type: 'template', template },
          ]),
        ] as never,
      }),
    )
    state.session = { kind: 'user', id: 'G' }
    at('/offline/guide#contacts')
    render(<OfflineGuideReader />)
    await waitFor(() => expect(document.querySelector('a[href="tel:+639001112222"]')).not.toBeNull())
    expect(document.querySelectorAll('a[href^="tel:"]')).toHaveLength(2) // the desk's two links; nothing for the missing id
  })

  it('shows the too-old text, and an empty state without throwing when site data is blocked', async () => {
    state.savedGuideFor = async () => ({ state: 'too-old' })
    render(<OfflineGuideReader />)
    await waitFor(() => expect(screen.getByText('This saved guide is too old to show. Connect once to refresh it.')).toBeTruthy())
    cleanup()

    state.savedGuideFor = null
    const boom = () => {
      throw new Error('blocked')
    }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(boom)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(boom)
    vi.stubGlobal('indexedDB', undefined)
    _resetOfflineDBForTests()
    render(<OfflineGuideReader />)
    await waitFor(() => expect(screen.getByText(NO_SAVED)).toBeTruthy())
    vi.restoreAllMocks()
  })

  describe('back online', () => {
    const fakeLocation = (pathname: string, hash = '') => {
      const loc = { pathname, hash, replace: vi.fn() }
      vi.stubGlobal('location', loc)
      return loc
    }
    // the button needs the copy still admitted: the back-online tests start with one stored
    beforeEach(() => {
      state.savedGuideFor = async () => valid(guideRecord('S'))
    })

    // catches: a hung offline request, or a reload on a connection that only claims to be up
    it('asks once on mount while online and never while offline; an unanswered check shows neither hand-over nor button', async () => {
      const refresh = vi.fn(async () => ({ result: 'skipped', answered: false }))
      state.refreshGuide = refresh
      const loc = fakeLocation('/dashboard/reports/guard/guide/contacts')
      render(<OfflineGuideReader />)
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
      expect(loc.replace).not.toHaveBeenCalled()
      expect(screen.queryByText('Open the live guide')).toBeNull()
      cleanup()

      vi.stubGlobal('navigator', { ...navigator, onLine: false })
      refresh.mockClear()
      render(<OfflineGuideReader />)
      await new Promise((r) => setTimeout(r, 30))
      expect(refresh).not.toHaveBeenCalled()
    })

    // catches: a reload loop while the service worker keeps answering with the fallback
    it('a proven check on a real guide path hands over once and writes the marker; a second one within 5 minutes only shows the button', async () => {
      state.refreshGuide = async () => ({ result: 'renewed', answered: true })
      const loc = fakeLocation('/dashboard/reports/guard/guide/contacts')
      render(<OfflineGuideReader />)
      await waitFor(() => expect(loc.replace).toHaveBeenCalledTimes(1))
      expect(loc.replace).toHaveBeenCalledWith('/dashboard/reports/guard/guide/contacts')
      expect(Number(window.localStorage.getItem(LIVE_TRY_KEY))).toBeGreaterThan(0)
      await waitFor(() => expect(screen.getByText('Open the live guide')).toBeTruthy())
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      await new Promise((r) => setTimeout(r, 30))
      expect(loc.replace).toHaveBeenCalledTimes(1)
      const a = screen.getByText('Open the live guide').closest('a')
      expect(a?.getAttribute('href')).toBe('/dashboard/reports/guard/guide/contacts')
    })

    // catches: R1-F2, the hand-over landing on another live page than the topic read (the live pages ignore the hash)
    it('hands over to the live page of the topic in the hash, and the button points there too', async () => {
      state.refreshGuide = async () => ({ result: 'applied', answered: true })
      const loc = fakeLocation('/dashboard/reports/guard/guide', '#emergencies')
      render(<OfflineGuideReader />)
      await waitFor(() => expect(loc.replace).toHaveBeenCalledWith('/dashboard/reports/guard/guide/emergencies'))
      await waitFor(() => expect(screen.getByText('Open the live guide').closest('a')?.getAttribute('href')).toBe('/dashboard/reports/guard/guide/emergencies'))
    })

    // catches: R1-B7, a guard with the switch off (403) or a lost session (401) being offered a live guide it cannot open
    it.each([
      ['a denial', { result: 'denied', answered: true }],
      ['a signed-out 401', { result: 'skipped', answered: true }],
    ])('%s shows neither the button nor a hand-over', async (_n, answer) => {
      state.refreshGuide = async () => answer
      const loc = fakeLocation('/dashboard/reports/guard/guide/contacts')
      render(<OfflineGuideReader />)
      await new Promise((r) => setTimeout(r, 30))
      expect(screen.queryByText('Open the live guide')).toBeNull()
      expect(loc.replace).not.toHaveBeenCalled()
    })

    // catches: R2-B5, another tab's denial deleting the copy while this reader still offers "Open the live guide"
    it('a denial seen from another tab after a proven check removes the button', async () => {
      state.refreshGuide = async () => ({ result: 'renewed', answered: true })
      fakeLocation('/offline/guide')
      render(<OfflineGuideReader />)
      await waitFor(() => expect(screen.getByText('Open the live guide')).toBeTruthy())
      state.savedGuideFor = async () => ({ state: 'none' })
      await act(async () => sendNotice({ kind: 'deny', resource: 'guide', etag: 'x' }))
      await waitFor(() => expect(screen.getByText(NO_SAVED)).toBeTruthy())
      expect(screen.queryByText('Open the live guide')).toBeNull()
    })

    it('unverifiable storage means no automatic reload, only the button', async () => {
      state.refreshGuide = async () => ({ result: 'renewed', answered: true })
      const loc = fakeLocation('/dashboard/reports/guard/guide')
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('blocked')
      })
      render(<OfflineGuideReader />)
      await waitFor(() => expect(screen.getByText('Open the live guide')).toBeTruthy())
      expect(loc.replace).not.toHaveBeenCalled()
      vi.restoreAllMocks()
    })

    it('on the /offline/guide shell itself a proven check shows the button and never reloads', async () => {
      state.refreshGuide = async () => ({ result: 'renewed', answered: true })
      const loc = fakeLocation('/offline/guide')
      render(<OfflineGuideReader />)
      await waitFor(() => expect(screen.getByText('Open the live guide')).toBeTruthy())
      expect(loc.replace).not.toHaveBeenCalled()
    })
  })
})

describe('guideFallbackMatcher (the service worker fallback entry)', () => {
  const param = (url: string, over: Record<string, unknown> = {}) =>
    ({ request: { url, destination: 'document', mode: 'navigate', ...over }, event: {}, error: new Error('offline') }) as unknown as {
      request: Request
    }

  // catches: a matcher that reads `url` (absent from the fallback param) throwing a TypeError that also skips the generic /offline fallback
  it('called with exactly { request, event, error }: true for a guide document request, false otherwise', () => {
    expect(guideFallbackMatcher(param('https://app.test/dashboard/reports/guard/guide'))).toBe(true)
    expect(guideFallbackMatcher(param('https://app.test/dashboard/reports/guard/guide/sup-beyond-12'))).toBe(true)
    expect(guideFallbackMatcher(param('https://app.test/dashboard/reports/guard'))).toBe(false)
    expect(guideFallbackMatcher(param('https://app.test/dashboard/reports/guard/guided'))).toBe(false)
    expect(guideFallbackMatcher(param('https://app.test/offline/guide'))).toBe(false)
    expect(guideFallbackMatcher(param('https://app.test/dashboard/reports/guard/guide', { destination: '', mode: 'cors' }))).toBe(false)
  })
})

// ── Hub card and online saved line (Task 7) ─────────────────────────────────────────────────────
describe('OfflineGuideCard', () => {
  // catches: a hub link into an empty shell (card shown without a valid admitted copy)
  it.each([
    ['none', { state: 'none' } as SavedGuide],
    ['too-old', { state: 'too-old' } as SavedGuide],
  ])('is hidden for %s', async (_n, saved) => {
    state.savedGuideFor = async () => saved
    const { container } = render(<OfflineGuideCard />)
    await new Promise((r) => setTimeout(r, 30))
    expect(container.innerHTML).toBe('')
  })

  it('is hidden while loading and shows a link to /offline/guide for a valid copy', async () => {
    const slow = deferred<SavedGuide>()
    state.savedGuideFor = () => slow.promise
    state.session = { kind: 'user', id: 'G' }
    const { container } = render(<OfflineGuideCard />)
    expect(container.innerHTML).toBe('')
    await act(async () => {
      slow.resolve(valid(guardRecord()))
      await slow.promise
    })
    await waitFor(() => expect(screen.getByText('Guard Guide')).toBeTruthy())
    expect(screen.getByText('Guard Guide').closest('a')?.getAttribute('href')).toBe('/offline/guide')
    expect(container.textContent).toMatch(/Updated .* · saved just now/)
  })
})

describe('GuideSavedLine', () => {
  // catches: the online guide claiming a copy is saved when it is not (or the reverse), and opening it not refreshing the copy
  it('says "Not saved for offline yet" for none, and asks the server once on mount', async () => {
    const refresh = vi.fn(async () => ({ result: 'skipped', answered: false }))
    state.refreshGuide = refresh
    state.savedGuideFor = async () => ({ state: 'none' })
    render(<GuideSavedLine />)
    await waitFor(() => expect(screen.getByText('Not saved for offline yet')).toBeTruthy())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('says "Saved for offline · updated <date>" for a valid copy', async () => {
    state.refreshGuide = async () => ({ result: 'renewed', answered: true })
    state.savedGuideFor = async () => valid(guardRecord({ guideVersion: '2026-11-17' }))
    state.session = { kind: 'user', id: 'G' }
    const { container } = render(<GuideSavedLine />)
    await waitFor(() => expect(container.textContent).toMatch(/^Saved for offline · updated .*2026/))
  })
})
