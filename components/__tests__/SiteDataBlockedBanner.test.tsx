import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'

const ORIGINAL_LS = Object.getOwnPropertyDescriptor(window, 'localStorage')!
const ORIGINAL_COOKIE = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!

function denyStorage() {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() { throw new DOMException("Access is denied for this document.", 'SecurityError') },
  })
}

function denyCookies() {
  // jsdom happily stores cookies, so model a browser that swallows the write.
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => '',
    set: () => {},
  })
}

async function renderBanner() {
  await act(async () => { render(<SiteDataBlockedBanner />) })
}

beforeEach(() => {
  Object.defineProperty(navigator, 'cookieEnabled', { configurable: true, value: true })
})

afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'localStorage', ORIGINAL_LS)
  Object.defineProperty(document, 'cookie', ORIGINAL_COOKIE)
  vi.restoreAllMocks()
})

describe('SiteDataBlockedBanner', () => {
  it('renders nothing when cookies and storage both work', async () => {
    await renderBanner()
    expect(screen.queryByRole('list')).toBeNull()
    expect(document.body.textContent).toBe('')
  })

  it('warns that sign-in cannot work when cookies are blocked', async () => {
    denyCookies()
    await renderBanner()
    expect(screen.getByText(/allow cookies for eaglewatch to sign in/i)).toBeInTheDocument()
    expect(screen.getByText(/keep sending you back to this page/i)).toBeInTheDocument()
  })

  it('warns only about lost preferences when storage alone is blocked', async () => {
    denyStorage()
    await renderBanner()
    expect(screen.getByText(/blocking eaglewatch site data/i)).toBeInTheDocument()
    expect(screen.getByText(/sign-in will work/i)).toBeInTheDocument()
  })

  it('probing does not throw when reading localStorage is denied', () => {
    denyStorage()
    expect(() => renderBanner()).not.toThrow()
  })

  it('treats navigator.cookieEnabled === false as a hard block', async () => {
    Object.defineProperty(navigator, 'cookieEnabled', { configurable: true, value: false })
    await renderBanner()
    expect(screen.getByText(/allow cookies for eaglewatch to sign in/i)).toBeInTheDocument()
  })

  it('leaves no probe cookie behind', async () => {
    await renderBanner()
    expect(document.cookie).not.toContain('__ew_cookie_probe__')
  })
})
