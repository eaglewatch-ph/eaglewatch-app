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
vi.mock('@/lib/offline/queue', () => ({
  listQueueChecked: queue.listQueueChecked,
  subscribeQueueChange: (cb: () => void) => {
    queue.listeners.add(cb)
    return () => queue.listeners.delete(cb)
  },
}))

import { NewAddressBanner, NEW_ADDRESS_DISMISSED_KEY, NEW_ADDRESS_SNOOZE_MS } from '../NewAddressBanner'

const NOW = Date.parse('2026-11-20T08:00:00Z')

function setHost(hostname: string) {
  vi.stubGlobal('location', { ...window.location, hostname, href: `https://${hostname}/dashboard` })
}

async function mount() {
  await act(async () => { render(<NewAddressBanner />) })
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
  it('links to the new address login in the same tab', async () => {
    await mount()
    const link = screen.getByRole('link', { name: /switch now/i })
    expect(link.getAttribute('href')).toBe('https://ewiapp.eaglewatch.ph/login')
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
    expect(link.getAttribute('href')).toBe('https://ewiapp.eaglewatch.ph/login')
    expect(link.getAttribute('target')).toBeNull()
    expect(screen.getByText(/Open in Chrome/)).toBeTruthy()
    expect(screen.getByText(/Safari button/)).toBeTruthy()
  })

  it('shows the standalone steps in Taglish, with the Lumipat na link kept', async () => {
    window.localStorage.setItem(GUARD_LANG_KEY, 'tl')
    setStandalone(true)
    await mount()
    expect(screen.getByRole('link', { name: 'Lumipat na' }).getAttribute('href')).toBe('https://ewiapp.eaglewatch.ph/login')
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

describe('NewAddressBanner — where it is mounted', () => {
  it('sits in the dashboard layout inside its own RootWidgetBoundary', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const src = readFileSync(resolve(__dirname, '../../app/dashboard/layout.tsx'), 'utf8')
    expect(src).toMatch(/<RootWidgetBoundary label="NewAddressBanner">\s*<NewAddressBanner \/>\s*<\/RootWidgetBoundary>/)
  })
})
