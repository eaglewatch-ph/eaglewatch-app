/**
 * @vitest-environment jsdom
 */
// CHARACTERIZATION TEST — the contract for the shared-shell refactor.
//
// InAppBrowserBanner and SiteDataBlockedBanner hand-rolled the same amber card
// chrome and the same warning icon. Pulling that into one component is a
// refactor, not a redesign: SiteDataBlockedBanner shipped days ago (#1171) and
// the inline variant is live on the dashboard shell and the offline hub.
//
// So this file does not assert what the markup *should* be — it pins what it
// WAS, byte for byte, before the shell was extracted, with ONE deliberate
// deviation: InAppBrowserBanner's warning icon had no `aria-hidden` while its
// sibling's did, so a screen reader announced a decorative triangle on one
// sign-in banner and not the other. Sharing a shell made that inconsistency
// impossible to keep by accident, so the icon is now always `aria-hidden` and
// the prop that made it opt-in is gone. Every other character of both banners'
// output, in every state, is unchanged; if the refactor alters one of them the
// snapshot reds. Deleting this file is the only way to "fix" a real regression,
// which is the point.
//
// Every state both banners can render is covered, including the two that render
// nothing — an extraction that accidentally makes a banner always-visible is
// exactly the kind of regression a happy-path-only snapshot would miss.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, cleanup, act } from '@testing-library/react'
import InAppBrowserBanner from '@/components/InAppBrowserBanner'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'

vi.mock('@/lib/monitoring/report-storage-blocked', () => ({
  reportStorageBlocked: vi.fn(),
}))

const ORIGINAL_LS = Object.getOwnPropertyDescriptor(window, 'localStorage')!
const ORIGINAL_COOKIE = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!
const ORIGINAL_UA = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent')!

function setUA(ua: string) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => ua })
}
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
  Object.defineProperty(navigator, 'cookieEnabled', { configurable: true, value: true })
  setUA('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36')
})

afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'localStorage', ORIGINAL_LS)
  Object.defineProperty(document, 'cookie', ORIGINAL_COOKIE)
  Object.defineProperty(navigator, 'userAgent', ORIGINAL_UA)
  vi.restoreAllMocks()
})

/** Render and return the exact HTML the page would receive. */
async function html(ui: React.ReactElement): Promise<string> {
  let container!: HTMLElement
  await act(async () => { container = render(ui).container })
  return container.innerHTML
}

describe('InAppBrowserBanner markup is unchanged by the shell extraction', () => {
  it('named in-app browser (Facebook)', async () => {
    setUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 [FBAN/FBIOS;FBAV/440.0]')
    expect(await html(<InAppBrowserBanner />)).toMatchSnapshot()
  })

  it('unnamed in-app browser (bare Android WebView `; wv)`)', async () => {
    setUA('Mozilla/5.0 (Linux; Android 13; wv) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36')
    expect(await html(<InAppBrowserBanner />)).toMatchSnapshot()
  })

  it('a real browser renders nothing', async () => {
    expect(await html(<InAppBrowserBanner />)).toBe('')
  })
})

describe('SiteDataBlockedBanner markup is unchanged by the shell extraction', () => {
  it('card variant, cookies blocked (hard block — cannot sign in)', async () => {
    denyCookies()
    denyStorage()
    expect(await html(<SiteDataBlockedBanner />)).toMatchSnapshot()
  })

  it('card variant, storage blocked only (degraded, sign-in still works)', async () => {
    denyStorage()
    expect(await html(<SiteDataBlockedBanner variant="card" />)).toMatchSnapshot()
  })

  it('inline variant, cookies blocked (hard block)', async () => {
    denyCookies()
    denyStorage()
    expect(await html(<SiteDataBlockedBanner variant="inline" />)).toMatchSnapshot()
  })

  it('inline variant, storage blocked only', async () => {
    denyStorage()
    expect(await html(<SiteDataBlockedBanner variant="inline" />)).toMatchSnapshot()
  })

  it('nothing blocked renders nothing, in both variants', async () => {
    expect(await html(<SiteDataBlockedBanner />)).toBe('')
    cleanup()
    expect(await html(<SiteDataBlockedBanner variant="inline" />)).toBe('')
  })
})
