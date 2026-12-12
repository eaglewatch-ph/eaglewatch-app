/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getSession: () => new Promise(() => {}) } }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery: vi.fn() }))

import AuthLockHangBanner from '@/components/auth/AuthLockHangBanner'
import { _resetAuthLockHangForTests, noteAuthLockHang } from '@/lib/supabase/auth-lock-health'

const reload = vi.fn()
const realLocation = window.location
beforeEach(() => {
  _resetAuthLockHangForTests()
  reload.mockReset()
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, reload } })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
})

describe('AuthLockHangBanner', () => {
  it('renders nothing by default', async () => {
    const { container } = render(<AuthLockHangBanner />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows EN + TL text and an alert role once a hang was noted', async () => {
    render(<AuthLockHangBanner />)
    await act(async () => { noteAuthLockHang('upload') })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText(/Sign-in is stuck on this phone\. Reload to fix it\./)).toBeInTheDocument()
    expect(screen.getByText(/Naka-stuck ang sign-in sa phone na ito\. I-reload para maayos\./)).toBeInTheDocument()
  })

  it('is hidden while the phone is offline (reloading there fixes nothing), and returns when back online', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    render(<AuthLockHangBanner />)
    await act(async () => { window.dispatchEvent(new Event('offline')) })
    await act(async () => { noteAuthLockHang('upload') })
    expect(screen.queryByRole('alert')).toBeNull()
    online.mockReturnValue(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('Reload calls window.location.reload', async () => {
    render(<AuthLockHangBanner />)
    await act(async () => { noteAuthLockHang('realtime') })
    fireEvent.click(screen.getByRole('button', { name: /Reload the page/ }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('Dismiss hides it, and a later note does not bring it back on this page load', async () => {
    render(<AuthLockHangBanner />)
    await act(async () => { noteAuthLockHang('upload') })
    fireEvent.click(screen.getByRole('button', { name: /Dismiss/ }))
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { noteAuthLockHang('realtime') })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('R4-F2: the banner hides when the last note is withdrawn', async () => {
    render(<AuthLockHangBanner />)
    let a!: () => boolean
    let b!: () => boolean
    await act(async () => { a = noteAuthLockHang('upload'); b = noteAuthLockHang('realtime') })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await act(async () => { a() })
    expect(screen.getByRole('alert')).toBeInTheDocument() // another note is still outstanding
    await act(async () => { b() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('R4-F2: dismiss, then the hang is withdrawn, then a NEW hang shows the banner again', async () => {
    render(<AuthLockHangBanner />)
    let w!: () => boolean
    await act(async () => { w = noteAuthLockHang('upload') })
    fireEvent.click(screen.getByRole('button', { name: /Dismiss/ }))
    await act(async () => { w() })
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { noteAuthLockHang('realtime') })
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('the floating variant overlays the top of the screen', async () => {
    render(<AuthLockHangBanner variant="floating" />)
    await act(async () => { noteAuthLockHang('showcase') })
    expect(screen.getByRole('alert').className).toContain('fixed')
  })
})
