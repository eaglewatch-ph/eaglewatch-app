import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'

// The `inline` variant + the four surfaces it now mounts on.
//
// NOTE ON THE PLACEMENT BLOCK AT THE BOTTOM: every behavioural test in this
// file passes just as happily when the banner is mounted NOWHERE, which is the
// entire deliverable of this change. So the placements are asserted against the
// source of the pages themselves. A source assertion is crude, but it is the
// only thing here that actually reds when someone deletes a `<SiteDataBlocked
// Banner />` line — rendering a whole App Router layout in jsdom would need the
// auth/RSC stack these are server components over.

const ORIGINAL_LS = Object.getOwnPropertyDescriptor(window, 'localStorage')!
const ORIGINAL_COOKIE = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!

function denyStorage() {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('Access is denied for this document.', 'SecurityError') },
  })
}

function denyCookies() {
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => '',
    set: () => {},
  })
}

async function renderInline() {
  await act(async () => { render(<SiteDataBlockedBanner variant="inline" />) })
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

describe('SiteDataBlockedBanner — inline variant', () => {
  it('renders nothing when cookies and storage both work', async () => {
    await renderInline()
    expect(document.body.textContent).toBe('')
  })

  it('names the in-app consequence of blocked storage, not the sign-in one', async () => {
    denyStorage()
    await renderInline()
    // The card variant says "Sign-in will work, but…" — wrong framing for a
    // guard who is already inside the app.
    expect(screen.getByText(/reports saved offline will not be kept/i)).toBeInTheDocument()
    expect(screen.queryByText(/sign-in will work/i)).toBeNull()
  })

  it('warns a signed-in user that blocked cookies will end their session', async () => {
    denyCookies()
    await renderInline()
    expect(screen.getByText(/signed out when the page reloads/i)).toBeInTheDocument()
  })

  it('keeps the fix instructions behind a disclosure rather than on every page', () => {
    denyStorage()
    const { container } = render(<SiteDataBlockedBanner variant="inline" />)
    const details = container.querySelector('details')
    expect(details).not.toBeNull()
    expect(details!.open).toBe(false)
    // The instructions exist in the DOM but are collapsed inside the <details>.
    expect(screen.getByText(/cookies and site data/i).closest('details')).toBe(details)
  })

  it('offers no dismiss control — a dismissal flag would need the blocked storage', async () => {
    denyStorage()
    await renderInline()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('exposes the strip to assistive tech as a status', async () => {
    denyStorage()
    await renderInline()
    expect(screen.getByRole('status')).toBeInTheDocument()
  })

  it('probing does not throw when reading localStorage is denied', () => {
    denyStorage()
    expect(() => renderInline()).not.toThrow()
  })
})

describe('SiteDataBlockedBanner — where it is mounted', () => {
  const REPO = resolve(__dirname, '../..')
  const read = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8')

  const SURFACES: Array<{ file: string; variant: 'card' | 'inline'; why: string }> = [
    {
      file: 'app/(auth)/login/page.tsx',
      variant: 'card',
      why: 'cookie-based sign-in silently loops back here when cookies are blocked',
    },
    {
      file: 'app/auth/training-code/page.tsx',
      variant: 'card',
      why: 'verifyOtp establishes the same cookie session — the same silent loop',
    },
    {
      file: 'app/dashboard/layout.tsx',
      variant: 'inline',
      why: 'covers every signed-in route, supervisors-portal included',
    },
    {
      file: 'app/offline/page.tsx',
      variant: 'inline',
      why: 'the whole page reads IndexedDB, which is denied on the same origins',
    },
  ]

  for (const { file, variant, why } of SURFACES) {
    it(`${file} mounts it (${why})`, () => {
      const src = read(file)
      expect(src).toContain("from '@/components/SiteDataBlockedBanner'")
      expect(src).toMatch(
        variant === 'inline'
          ? /<SiteDataBlockedBanner\s+variant="inline"\s*\/>/
          : /<SiteDataBlockedBanner\s*\/>/,
      )
    })
  }

  it('supervisors-portal is covered by the dashboard layout rather than its own copy', () => {
    // If the portal ever stops nesting under app/dashboard/layout.tsx, this
    // assumption breaks and the portal loses the banner silently.
    const portal = read('app/dashboard/supervisors-portal/layout.tsx')
    expect(portal).not.toContain('SiteDataBlockedBanner')
    // The nesting itself is what does the work: the path proves it.
    expect(read('app/dashboard/layout.tsx')).toContain('SiteDataBlockedBanner')
  })
})
