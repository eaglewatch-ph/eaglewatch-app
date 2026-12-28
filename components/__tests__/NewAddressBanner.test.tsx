// components/__tests__/NewAddressBanner.test.tsx
//
// The nudge to move from eaglewatch.vercel.app to ewiapp.eaglewatch.ph (#2087 phase 2).
// The offline queue module is mocked (listQueueChecked with its real { ok, rows } / { ok: false } shape
// + a change event we fire by hand); drafts and the dismissal live in the real jsdom localStorage.
// next/navigation's usePathname is mocked so each test picks the route.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react'
import { DRAFT_PREFIX, DEFAULT_TTL_MS, writeDraft, removeDraft } from '@/lib/forms/draft-storage'
import { GUARD_LANG_KEY } from '@/lib/guard-lang'

type Checked = { ok: true; rows: Array<{ status: string }> } | { ok: false; unavailable: boolean }
const queue = vi.hoisted(() => ({
  listQueueChecked: vi.fn<() => Promise<Checked>>(),
  listeners: new Set<() => void>(),
}))
const nav = vi.hoisted(() => ({ pathname: '/dashboard/reports/guard' }))
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }))
// Who the auth cookie names right now.
const cookie = vi.hoisted(() => ({ session: { kind: 'user', id: 'account-a' } as { kind: string; id?: string } }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => cookie.session }))
vi.mock('@/lib/offline/queue', () => ({
  listQueueChecked: queue.listQueueChecked,
  subscribeQueueChange: (cb: () => void) => {
    queue.listeners.add(cb)
    return () => queue.listeners.delete(cb)
  },
}))

import {
  NewAddressBanner, AUTO_MOVE_DELAY_MS, NEW_ADDRESS_DISMISSED_KEY, NEW_ADDRESS_MOVED_KEY, NEW_ADDRESS_SNOOZE_MS,
} from '../NewAddressBanner'
import InstallPrompt from '@/components/pwa/InstallPrompt'

const NOW = Date.parse('2026-11-20T08:00:00Z')

function setHost(hostname: string) {
  vi.stubGlobal('location', { ...window.location, hostname, pathname: nav.pathname, search: '', href: `https://${hostname}/dashboard` })
}

const WHO = '0123456789abcdef'
// The identity check on the new address, carrying the landing page the phone was on.
const HANDOFF = `https://ewiapp.eaglewatch.ph/dashboard/moved?to=%2Fdashboard%2Freports%2Fguard&who=${WHO}`
const banner = (autoMove = true) => <NewAddressBanner autoMove={autoMove} accountId="account-a" accountTag={WHO} />

async function mount(autoMove = true) {
  let view!: ReturnType<typeof render>
  await act(async () => { view = render(banner(autoMove)) })
  return view
}

const rowsOf = (...statuses: string[]): Checked => ({ ok: true, rows: statuses.map((status) => ({ status })) })

function setOnline(v: boolean) {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(v)
}

function setStandalone(v: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: v && q === '(display-mode: standalone)', media: q, addEventListener() {}, removeEventListener() {} }))
}

/** Flushes the async listQueueChecked() the banner awaits. */
async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

beforeEach(() => {
  window.localStorage.clear()
  cookie.session = { kind: 'user', id: 'account-a' }
  queue.listeners.clear()
  queue.listQueueChecked.mockReset().mockResolvedValue(rowsOf())
  nav.pathname = '/dashboard/reports/guard'
  setOnline(true)
  setStandalone(false)
  setHost('eaglewatch.vercel.app')
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('NewAddressBanner — when it shows', () => {
  it('shows on eaglewatch.vercel.app with an empty queue and no drafts', async () => {
    await mount()
    expect(screen.getByRole('status')).toBeTruthy()
    expect(screen.getByText('EagleWatch has a new address')).toBeTruthy()
  })

  it.each(['ewiapp.eaglewatch.ph', 'localhost', 'eaglewatch-git-x-team.vercel.app'])('is hidden on %s', async (host) => {
    setHost(host)
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
    expect(queue.listQueueChecked).not.toHaveBeenCalled()
  })

  it.each([['pending'], ['sending'], ['failed'], ['stale pending shown as failed']])('is hidden while a report is %s', async (label) => {
    // applyStale() turns an old pending row into 'failed' before the banner reads it.
    const status = label === 'stale pending shown as failed' ? 'failed' : label
    queue.listQueueChecked.mockResolvedValue(rowsOf('noted', status))
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('is hidden when the only rows are failed reports', async () => {
    queue.listQueueChecked.mockResolvedValue(rowsOf('failed', 'failed'))
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows when the queue holds only noted rows', async () => {
    queue.listQueueChecked.mockResolvedValue(rowsOf('noted', 'noted'))
    await mount()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('is hidden when the queue could not be read (ok: false, as the real helper reports it)', async () => {
    queue.listQueueChecked.mockResolvedValue({ ok: false, unavailable: false })
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
    queue.listQueueChecked.mockResolvedValue({ ok: false, unavailable: true })
    await act(async () => { queue.listeners.forEach((cb) => cb()) })
    await settle()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('is hidden when any draft exists, including another account\'s', async () => {
    window.localStorage.setItem(`${DRAFT_PREFIX}guard-soundoff:someone-elses-user-id`, '{}')
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('ignores a draft key whose envelope expired (older than the draft TTL)', async () => {
    window.localStorage.setItem(`${DRAFT_PREFIX}guard-uir-revise:u1:rec1`, JSON.stringify({ v: 1, savedAt: NOW - DEFAULT_TTL_MS - 1, data: { a: 1 } }))
    await mount()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('still counts a draft key that is just inside the TTL', async () => {
    window.localStorage.setItem(`${DRAFT_PREFIX}guard-uir-revise:u1:rec1`, JSON.stringify({ v: 1, savedAt: NOW - DEFAULT_TTL_MS + 60_000, data: { a: 1 } }))
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('counts an unparseable draft value as a draft (fail closed)', async () => {
    window.localStorage.setItem(`${DRAFT_PREFIX}guard-uir-revise:u1:rec1`, 'not json {{')
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('is hidden for a photos draft key too', async () => {
    window.localStorage.setItem(`${DRAFT_PREFIX}uir:u1:photos`, '[]')
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('is hidden when the queue check throws', async () => {
    queue.listQueueChecked.mockRejectedValue(new Error('IndexedDB blocked'))
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('is hidden when localStorage throws', async () => {
    vi.spyOn(Storage.prototype, 'key').mockImplementation(() => { throw new Error('SecurityError') })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError') })
    window.localStorage.setItem('unrelated', '1')
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('NewAddressBanner — route', () => {
  it.each([
    '/dashboard',
    '/dashboard/',
    '/dashboard/reports/guard',
    '/dashboard/supervisors-portal',
    '/dashboard/reports/securityassistant',
    // the other form-free default-landing choices (lib/settings/landing-options.ts)
    '/dashboard/reports/guard/soundoff',
    '/dashboard/reports/securityassistant/soundoff',
    '/dashboard/notifications',
    '/dashboard/notifications/',
  ])('shows on the landing page %s', async (p) => {
    nav.pathname = p
    await mount()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it.each([
    '/dashboard/reports/guard/uir/new',
    '/dashboard/reports/guard/soundoff/new',
    '/dashboard/reports/guard/uir/abc123',
    '/dashboard/reports/securityassistant/critical-incident/new',
    '/dashboard/training/exam/m1',
    '/dashboard/settings',
    '/dashboard/reports/guard/arrival',
    '/dashboard/reports/securityassistant/soundoff/new',
    '/dashboard/reports/securityassistant/soundoff/inspection',
    '/dashboard/admin/manhour',
    '/dashboard/admin/deployment/guard-movement',
  ])('is hidden on the form route %s', async (p) => {
    nav.pathname = p
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('NewAddressBanner — connection', () => {
  it('is hidden while the phone is offline', async () => {
    setOnline(false)
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('hides on the offline event and returns on online', async () => {
    await mount()
    expect(screen.getByRole('status')).toBeTruthy()
    setOnline(false)
    await act(async () => { window.dispatchEvent(new Event('offline')) })
    await settle()
    expect(screen.queryByRole('status')).toBeNull()
    setOnline(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await settle()
    expect(screen.getByRole('status')).toBeTruthy()
  })
})

describe('NewAddressBanner — re-checks', () => {
  it('disappears when a draft appears', async () => {
    await mount()
    expect(screen.getByRole('status')).toBeTruthy()
    await act(async () => { writeDraft(`${DRAFT_PREFIX}uir:u1`, { note: 'half typed' }, NOW) })
    await settle()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('comes back when the draft is removed', async () => {
    const key = `${DRAFT_PREFIX}uir:u1`
    writeDraft(key, { note: 'x' }, NOW)
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
    await act(async () => { removeDraft(key) })
    await settle()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('disappears when a report is queued and returns once the queue is sent', async () => {
    await mount()
    queue.listQueueChecked.mockResolvedValue(rowsOf('pending'))
    await act(async () => { queue.listeners.forEach((cb) => cb()) })
    await settle()
    expect(screen.queryByRole('status')).toBeNull()
    queue.listQueueChecked.mockResolvedValue(rowsOf())
    await act(async () => { queue.listeners.forEach((cb) => cb()) })
    await settle()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('re-checks on window online', async () => {
    queue.listQueueChecked.mockResolvedValue(rowsOf('pending'))
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
    queue.listQueueChecked.mockResolvedValue(rowsOf())
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await settle()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('re-checks when the tab becomes visible', async () => {
    queue.listQueueChecked.mockResolvedValue(rowsOf('pending'))
    await mount()
    queue.listQueueChecked.mockResolvedValue(rowsOf())
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await settle()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('does not show if a draft appears while the queue check is in flight', async () => {
    let resolve!: (r: Checked) => void
    queue.listQueueChecked.mockReturnValue(new Promise<Checked>((r) => { resolve = r }))
    await mount()
    window.localStorage.setItem(`${DRAFT_PREFIX}uir:u1`, '{}')
    await act(async () => { resolve(rowsOf()) })
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('NewAddressBanner — dismiss', () => {
  it('"Later" hides it and stores the timestamp', async () => {
    await mount()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /later/i })) })
    expect(screen.queryByRole('status')).toBeNull()
    expect(window.localStorage.getItem(NEW_ADDRESS_DISMISSED_KEY)).toBe(String(NOW))
  })

  it('stays hidden after a remount within 3 days', async () => {
    window.localStorage.setItem(NEW_ADDRESS_DISMISSED_KEY, String(NOW - NEW_ADDRESS_SNOOZE_MS + 60_000))
    await mount()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('reappears after 3 days', async () => {
    window.localStorage.setItem(NEW_ADDRESS_DISMISSED_KEY, String(NOW - NEW_ADDRESS_SNOOZE_MS - 1))
    await mount()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('ignores a garbage dismissal value', async () => {
    window.localStorage.setItem(NEW_ADDRESS_DISMISSED_KEY, 'not-a-number')
    await mount()
    expect(screen.getByRole('status')).toBeTruthy()
  })
})

describe('NewAddressBanner — content', () => {
  it('links to the identity check on the new address, in the same tab', async () => {
    await mount()
    const link = screen.getByRole('link', { name: /switch now/i })
    expect(link.getAttribute('href')).toBe(HANDOFF)
    expect(link.getAttribute('target')).toBeNull()
  })

  it('has the how-to-add-to-home-screen steps for Android and iPhone', async () => {
    await mount()
    expect(screen.getByText('How to add to home screen')).toBeTruthy()
    expect(screen.getByText(/Android \(Chrome\)/)).toBeTruthy()
    expect(screen.getByText(/iPhone \(Safari\)/)).toBeTruthy()
  })

  it('shows the open-in-browser steps when the app runs installed (standalone)', async () => {
    setStandalone(true)
    await mount()
    expect(screen.getByText(/tap Switch now, open the page in your browser/)).toBeTruthy()
    expect(screen.getByText('Tap “Switch now”.')).toBeTruthy()
    expect(screen.getByText(/choose “Open in Chrome” \(Android: menu ⋮\) or the Safari button/)).toBeTruthy()
    expect(screen.getByText('Sign in there with Google.')).toBeTruthy()
    expect(screen.getByText(/add it to your home screen \(Chrome/)).toBeTruthy()
    expect(screen.getByText(/remove it\./)).toBeTruthy()
    expect(screen.queryByText(/Android \(Chrome\): tap the menu/)).toBeNull()
  })

  it('keeps the Switch now link in standalone, same tab, and its steps say to open it in Chrome / Safari', async () => {
    setStandalone(true)
    await mount()
    const link = screen.getByRole('link', { name: 'Switch now' })
    expect(link.getAttribute('href')).toBe(HANDOFF)
    expect(link.getAttribute('target')).toBeNull()
    expect(screen.getByText(/Open in Chrome/)).toBeTruthy()
    expect(screen.getByText(/Safari button/)).toBeTruthy()
  })

  it('shows the standalone steps in Taglish, with the Lumipat na link kept', async () => {
    window.localStorage.setItem(GUARD_LANG_KEY, 'tl')
    setStandalone(true)
    await mount()
    expect(screen.getByRole('link', { name: 'Lumipat na' }).getAttribute('href')).toBe(HANDOFF)
    expect(screen.getByText(/i-tap ang Lumipat na, buksan ang page sa browser/)).toBeTruthy()
    expect(screen.getByText('I-tap ang “Lumipat na”.')).toBeTruthy()
    expect(screen.getByText(/piliin ang “Open in Chrome”/)).toBeTruthy()
  })

  it('speaks Taglish when the guard language is tl', async () => {
    window.localStorage.setItem(GUARD_LANG_KEY, 'tl')
    await mount()
    expect(screen.getByText('May bagong address na ang EagleWatch')).toBeTruthy()
    expect(screen.getByRole('link', { name: /lumipat na/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: /ipaalala/i })).toBeTruthy()
    expect(screen.getByText('Paano idagdag sa home screen')).toBeTruthy()
  })
})

describe('NewAddressBanner — auto-move (#397)', () => {
  const replace = vi.fn()
  const probe = vi.fn<(url: string, init: RequestInit) => Promise<unknown>>()
  const TARGET = `https://ewiapp.eaglewatch.ph/dashboard/moved?to=%2Fdashboard%2Freports%2Fguard%3Ftab%3Dmine&who=${WHO}`
  const MOVING = /Taking you there in a few seconds/
  const PLAIN = /Tap to switch/
  const IOS_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

  const setUA = (ua: string) => vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(ua)
  const setVisibility = (v: DocumentVisibilityState) => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(v)
  const goTo = (pathname: string) => {
    nav.pathname = pathname
    vi.stubGlobal('location', { ...window.location, pathname, search: '?tab=mine', hash: '#top', replace })
  }
  const wait = async (ms = AUTO_MOVE_DELAY_MS) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
  const queueChanges = async (checked: Checked) => {
    queue.listQueueChecked.mockResolvedValue(checked)
    await act(async () => { queue.listeners.forEach((cb) => cb()) })
  }

  beforeEach(() => {
    // Timers only: Date.now stays the NOW spy above.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    replace.mockReset()
    probe.mockReset().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', probe)
    goTo('/dashboard/reports/guard')
  })

  afterEach(() => {
    cleanup()
    document.querySelectorAll('[data-test-dialog]').forEach((el) => el.remove())
    vi.useRealTimers()
  })

  it.each<[string, () => Promise<void> | void]>([
    ['a clean browser tab', () => {}],
    ['a tab last moved over 3 days ago', () => window.localStorage.setItem(NEW_ADDRESS_MOVED_KEY, String(NOW - NEW_ADDRESS_SNOOZE_MS - 1))],
    // The real banner: it is a role="dialog" that most browser-tab phones have on screen.
    ['a tab showing the install prompt', async () => { setUA(IOS_SAFARI); await act(async () => { render(<InstallPrompt />) }) }],
  ])('moves %s once, after the delay, to the same path and query', async (_name, arrange) => {
    await arrange()
    await mount()
    expect(screen.getByText(MOVING)).toBeTruthy()
    await wait(AUTO_MOVE_DELAY_MS - 1)
    expect(replace).not.toHaveBeenCalled()
    await wait(1)
    expect(replace.mock.calls).toEqual([[TARGET]])
    expect(window.localStorage.getItem(NEW_ADDRESS_MOVED_KEY)).toBe(String(NOW))
    expect(probe.mock.calls[0]).toEqual([
      'https://ewiapp.eaglewatch.ph/api/public/health',
      expect.objectContaining({ mode: 'cors', cache: 'no-store', credentials: 'omit' }),
    ])
  })

  it.each<[string, 'plain' | 'hidden', () => void]>([
    ['a pending report', 'hidden', () => { queue.listQueueChecked.mockResolvedValue(rowsOf('pending')) }],
    ['a sending report', 'hidden', () => { queue.listQueueChecked.mockResolvedValue(rowsOf('sending')) }],
    ['a failed report', 'hidden', () => { queue.listQueueChecked.mockResolvedValue(rowsOf('failed')) }],
    ['an unreadable queue', 'hidden', () => { queue.listQueueChecked.mockResolvedValue({ ok: false, unavailable: false }) }],
    ['another account\'s draft', 'hidden', () => window.localStorage.setItem(`${DRAFT_PREFIX}uir:someone-else`, '{}')],
    ['no connection', 'hidden', () => { setOnline(false) }],
    ['a form page', 'hidden', () => goTo('/dashboard/reports/guard/uir/new')],
    ['another host', 'hidden', () => setHost('ewiapp.eaglewatch.ph')],
    ['"Later" within 3 days', 'hidden', () => window.localStorage.setItem(NEW_ADDRESS_DISMISSED_KEY, String(NOW - 60_000))],
    ['an installed copy', 'plain', () => setStandalone(true)],
    ['an in-app browser', 'plain', () => { setUA('Mozilla/5.0 (Linux; Android 13) [FB_IAB/FB4A;FBAV/440.0]') }],
    ['a move within 3 days', 'plain', () => window.localStorage.setItem(NEW_ADDRESS_MOVED_KEY, String(NOW - NEW_ADDRESS_SNOOZE_MS + 60_000))],
  ])('never moves with %s', async (_name, banner, arrange) => {
    arrange()
    await mount()
    await wait(3 * AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(screen.queryByText(MOVING)).toBeNull()
    expect(screen.queryByRole('status') !== null).toBe(banner === 'plain')
  })

  it('never moves under View as (autoMove false)', async () => {
    await mount(false)
    await wait(3 * AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
    if (screen.queryByText(PLAIN) === null) throw new Error('plain banner missing')
  })

  type View = Awaited<ReturnType<typeof mount>>
  const DRAFT = `${DRAFT_PREFIX}uir:u1`
  const openDialog = () => {
    const el = document.createElement('div')
    el.setAttribute('role', 'dialog')
    el.setAttribute('data-test-dialog', '')
    document.body.appendChild(el)
  }
  it.each<[string, (view: View) => unknown, (view: View) => unknown]>([
    ['a draft', () => act(async () => { writeDraft(DRAFT, { a: 1 }, NOW) }), () => act(async () => { removeDraft(DRAFT) })],
    ['a queued report', () => queueChanges(rowsOf('pending')), () => queueChanges(rowsOf())],
    ['a move to a form page',
      (view) => { goTo('/dashboard/settings'); return act(async () => { view.rerender(banner()) }) },
      (view) => { goTo('/dashboard/reports/guard'); return act(async () => { view.rerender(banner()) }) }],
    ['a hidden tab',
      () => { setVisibility('hidden'); return act(async () => { document.dispatchEvent(new Event('visibilitychange')) }) },
      () => { setVisibility('visible'); return act(async () => { document.dispatchEvent(new Event('visibilitychange')) }) }],
    ['an open dialog', () => openDialog(), () => document.querySelector('[data-test-dialog]')!.remove()],
  ])('holds back for %s during the wait, and waits again once it is gone', async (_name, appear, clear) => {
    const view = await mount()
    await wait(AUTO_MOVE_DELAY_MS / 2)
    await appear(view)
    await wait(AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
    await clear(view)
    await wait(AUTO_MOVE_DELAY_MS / 2 - 1)
    expect(replace).not.toHaveBeenCalled()
    await wait(AUTO_MOVE_DELAY_MS)
    expect(replace).toHaveBeenCalledTimes(1)
  })

  it('"Switch now" cancels the pending move, so coming Back does not send the guard off again', async () => {
    await mount()
    const link = screen.getByRole('link', { name: 'Switch now' })
    link.addEventListener('click', (e) => e.preventDefault())   // jsdom cannot navigate
    goTo('/dashboard/reports/guard')   // carries the query as it is at the tap, not as first rendered
    fireEvent.click(link)
    expect(link.getAttribute('href')).toBe(TARGET)
    await wait(3 * AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(NEW_ADDRESS_MOVED_KEY)).toBe(String(NOW))
  })

  // Another window can change who is signed in (View as, a sign-out, another guard) after this page rendered.
  it.each<[string, { kind: string; id?: string }]>([
    ['another account', { kind: 'user', id: 'account-b' }],
    ['nobody', { kind: 'signed-out' }],
    ['unreadable', { kind: 'unknown' }],
  ])('does not move when the sign-in cookie names %s by the end of the wait', async (_name, session) => {
    await mount()
    cookie.session = session
    await wait(3 * AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
  })

  it('drops a query too long to survive sign-in, keeping the page', async () => {
    vi.stubGlobal('location', { ...window.location, search: `?q=${'a'.repeat(600)}`, replace })
    await mount()
    await wait()
    expect(replace.mock.calls).toEqual([[HANDOFF]])
  })

  // The old address stays signed in after a move: on a shared phone the next person lands in that account here.
  it('tells a phone that has already moved to sign out here too on a shared phone', async () => {
    window.localStorage.setItem(NEW_ADDRESS_MOVED_KEY, String(NOW - 60_000))
    await mount()
    expect(screen.getByText('On a shared phone, sign out here too when you are done.')).toBeTruthy()
    cleanup()
    window.localStorage.removeItem(NEW_ADDRESS_MOVED_KEY)
    await mount()
    expect(screen.queryByText(/On a shared phone/)).toBeNull()
  })

  it('"Later" during the wait blocks the move', async () => {
    await mount()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /later/i })) })
    await wait(3 * AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
  })

  it.each<[string, 'queue' | 'probe', () => unknown]>([
    ['a report queued during the last queue read', 'queue', () => queueChanges(rowsOf('pending'))],
    ['a report queued during the probe', 'probe', () => queueChanges(rowsOf('pending'))],
    // Another tab's report with no BroadcastChannel message: only a queue read made after the probe sees it.
    ['a report queued during the probe that no listener announces', 'probe', () => { queue.listQueueChecked.mockResolvedValue(rowsOf('pending')) }],
    // Written straight to storage: no event announces it, only the re-read after the awaits sees it.
    ['a draft that appears unannounced during the probe', 'probe', () => window.localStorage.setItem(DRAFT, '{}')],
  ])('does not move for %s', async (_name, step, appear) => {
    await mount()
    let release!: () => void
    const held = new Promise<void>((r) => { release = r })
    if (step === 'queue') queue.listQueueChecked.mockReturnValueOnce(held.then(() => rowsOf()))
    else probe.mockReturnValueOnce(held.then(() => ({ ok: true, status: 200 })))
    await wait()
    await appear()
    await act(async () => { release() })
    await wait(3 * AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
  })

  it.each<[string, (url: string, init: RequestInit) => Promise<unknown>]>([
    ['fails', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['says the database or sign-in is down (503)', () => Promise.resolve({ ok: false, status: 503 })],
    ['is rate limiting this phone (429)', () => Promise.resolve({ ok: false, status: 429 })],
    ['never answers', (_url, init) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })],
  ])('stays, with the plain banner and no retry, when the new address %s', async (_name, answer) => {
    probe.mockImplementation(answer)
    await mount()
    await wait()
    await wait(5_000)
    expect(screen.getByText(PLAIN)).toBeTruthy()
    await wait(3 * AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('does not move when the stamp does not stick (no way to stop a loop)', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    await mount()
    await wait()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(replace).not.toHaveBeenCalled()
    expect(screen.getByText(PLAIN)).toBeTruthy()
  })

  it('unmounting cancels the move', async () => {
    const view = await mount()
    view.unmount()
    await wait(3 * AUTO_MOVE_DELAY_MS)
    expect(replace).not.toHaveBeenCalled()
  })
})

describe('NewAddressBanner — where it is mounted', () => {
  it('sits in the dashboard layout inside its own RootWidgetBoundary', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const src = readFileSync(resolve(__dirname, '../../app/dashboard/layout.tsx'), 'utf8')
    expect(src).toMatch(/<RootWidgetBoundary label="NewAddressBanner">\s*<NewAddressBanner autoMove=\{!impersonating\} accountId=\{authUser\?\.id \?\? null\}[^\n]*\/>\s*<\/RootWidgetBoundary>/)
  })
})
