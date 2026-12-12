// The banner is the only place in the app that already runs both probes, so it
// is where the Sentry count is taken from. Every test in
// report-storage-blocked.test.ts passes just as happily when nothing ever calls
// it — these assert the wiring.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, cleanup, act } from '@testing-library/react'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'

const reportStorageBlocked = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/report-storage-blocked', () => ({ reportStorageBlocked }))

const ORIGINAL_LS = Object.getOwnPropertyDescriptor(window, 'localStorage')!
const ORIGINAL_COOKIE = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!

function denyStorage() {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('Access is denied for this document.', 'SecurityError') },
  })
}

function denyCookies() {
  Object.defineProperty(document, 'cookie', { configurable: true, get: () => '', set: () => {} })
}

beforeEach(() => {
  reportStorageBlocked.mockClear()
  Object.defineProperty(navigator, 'cookieEnabled', { configurable: true, value: true })
})

afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'localStorage', ORIGINAL_LS)
  Object.defineProperty(document, 'cookie', ORIGINAL_COOKIE)
  vi.restoreAllMocks()
})

describe('SiteDataBlockedBanner — Sentry reporting', () => {
  it('reports blocked storage with the probe result', async () => {
    denyStorage()
    await act(async () => { render(<SiteDataBlockedBanner variant="inline" />) })
    expect(reportStorageBlocked).toHaveBeenCalledWith({
      storageBlocked: true,
      cookiesBlocked: false,
      surface: 'in-app',
    })
  })

  it('reports blocked cookies separately from blocked storage', async () => {
    denyCookies()
    await act(async () => { render(<SiteDataBlockedBanner />) })
    expect(reportStorageBlocked).toHaveBeenCalledWith({
      storageBlocked: false,
      cookiesBlocked: true,
      surface: 'signin',
    })
  })

  it('tags the sign-in surface separately from the in-app one', async () => {
    // Which of the two matters: blocked cookies at sign-in is a hard blocker,
    // blocked storage inside the app is only degradation.
    denyStorage()
    await act(async () => { render(<SiteDataBlockedBanner variant="card" />) })
    expect(reportStorageBlocked.mock.calls[0][0]).toMatchObject({ surface: 'signin' })
  })

  it('still calls through on a healthy browser and lets the reporter no-op', async () => {
    // The banner does not decide whether to report — keeping that judgement in
    // one place is what makes the dedupe and the volume ceiling meaningful.
    await act(async () => { render(<SiteDataBlockedBanner variant="inline" />) })
    expect(reportStorageBlocked).toHaveBeenCalledWith({
      storageBlocked: false,
      cookiesBlocked: false,
      surface: 'in-app',
    })
  })
})
