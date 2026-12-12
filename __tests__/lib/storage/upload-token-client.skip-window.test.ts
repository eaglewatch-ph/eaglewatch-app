// R4-F3: the upload skip window closes in ONE place, on the falling edge of the auth-lock hang flag, whichever
// caller's note is the last to be withdrawn.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn(), getSentryAuthGeneration: () => 0, setSentryUserIdIfUnknown: vi.fn() }))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery: vi.fn() }))

import { noteSessionTimedOut, resetUploadTokenState, shouldSkipBrowserSession } from '@/lib/storage/upload-token-client'
import { _resetAuthLockHangForTests, getAuthLockHang, noteAuthLockHang } from '@/lib/supabase/auth-lock-health'

beforeEach(() => { vi.useFakeTimers(); _resetAuthLockHangForTests(); resetUploadTokenState() })
afterEach(() => { vi.useRealTimers() })

// What an upload / the probe does on a hang: open the window, then note it.
const upload = () => { noteSessionTimedOut(); return noteAuthLockHang('upload') }
const probe = () => { noteSessionTimedOut(); return noteAuthLockHang('visibility') }
const realtime = () => noteAuthLockHang('realtime') // never touches the window itself

describe('skip window follows the hang flag', () => {
  it('stays open while any note is outstanding and closes when the last one is withdrawn', () => {
    const a = probe()
    const b = realtime()
    a()
    expect(getAuthLockHang()).toBe(true)
    expect(shouldSkipBrowserSession()).toBe(true)
    b()
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
  })
  it('closes whichever order the notes settle in (probe first, realtime second)', () => {
    const p = probe()
    const r = realtime()
    p()
    r()
    expect(shouldSkipBrowserSession()).toBe(false)
  })
  it('closes whichever order the notes settle in (realtime first, probe second)', () => {
    const p = probe()
    const r = realtime()
    r()
    p()
    expect(shouldSkipBrowserSession()).toBe(false)
  })
  it('a window opened by an upload while the flag is already up still closes when the flag falls', () => {
    const r = realtime()
    const u = upload()
    u()
    expect(shouldSkipBrowserSession()).toBe(true)
    r()
    expect(shouldSkipBrowserSession()).toBe(false)
  })
  it('a note that is never withdrawn (a real stuck lock) keeps the window until it expires on its own', () => {
    probe()
    realtime()()
    expect(shouldSkipBrowserSession()).toBe(true)
    vi.advanceTimersByTime(60_001)
    expect(shouldSkipBrowserSession()).toBe(false)
  })
})
