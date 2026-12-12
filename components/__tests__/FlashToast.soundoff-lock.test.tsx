import { describe, it, expect, vi, beforeEach } from 'vitest'
import { StrictMode } from 'react'
import { render } from '@testing-library/react'
import { periodLockMessage } from '@/lib/dtr-scope'
import { SOUNDOFF_DELETE_OTHER_SITE } from '@/lib/soundoff/staff-write-access'
import { LOCKED_WRITE_BUSY } from '@/lib/soundoff/locked-write'

// deleteGuardSoundoff redirects a period-lock refusal to ?flash=soundoff_period_closed|unknown
// (a thrown error is redacted in production). FlashToast holds the wording client-side, so pin
// it to the server's periodLockMessage — the two copies must not drift.
const toast = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }))
let flash: string | null = null
vi.mock('sonner', () => ({ toast }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (k: string) => (k === 'flash' ? flash : null) }),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/lib/forms/flash-draft-clear', () => ({ clearDraftsForFlash: vi.fn() }))

import FlashToast from '@/components/FlashToast'

beforeEach(() => { toast.error.mockReset(); toast.success.mockReset(); flash = null })

describe('FlashToast — sound-off period-lock refusals', () => {
  it('soundoff_delete_other_site (staff delete refused by the neighbourhood rule) shows the server wording', () => {
    flash = 'soundoff_delete_other_site'
    render(<FlashToast />)
    expect(toast.error).toHaveBeenCalledWith(SOUNDOFF_DELETE_OTHER_SITE)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('soundoff_write_busy (History delete found the guard busy) shows the retry wording, not the payroll-period text', () => {
    flash = 'soundoff_write_busy'
    render(<FlashToast />)
    expect(toast.error).toHaveBeenCalledWith(LOCKED_WRITE_BUSY)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it.each([
    ['soundoff_period_closed', 'closed'],
    ['soundoff_period_unknown', 'unknown'],
  ] as const)('%s shows an error toast with the periodLockMessage wording', (key, state) => {
    flash = key
    render(<FlashToast />)
    expect(toast.error).toHaveBeenCalledWith(periodLockMessage(state))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it.each([
    ['soundoff_neighbour_not_served', /move another sound-off of this guard onto a day its store was closed\. Fix or move that entry first\./],
    ['soundoff_served_check_unavailable', /Couldn't check whether this detachment was in service on that date — try again\./],
  ] as const)('%s (closed-store neighbour check on the guard delete) shows an error toast', (key, text) => {
    flash = key
    render(<FlashToast />)
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(text))
    expect(toast.success).not.toHaveBeenCalled()
  })
})

// R2-F2: FlashToast is mounted once in the dashboard layout, and a same-route server-action redirect (the guard delete, the duplicate
// prompt on /new) only changes ?flash=. The toast must follow the param, not just the first mount, and never fire twice for one value.
describe('FlashToast — a ?flash= that arrives after mount (same-route redirect)', () => {
  it('mounted with no flash, then ?flash=soundoff_neighbour_not_served lands -> one error toast', () => {
    const { rerender } = render(<FlashToast />)
    expect(toast.error).not.toHaveBeenCalled()
    flash = 'soundoff_neighbour_not_served'
    rerender(<FlashToast />)
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/move another sound-off of this guard/))
    // The re-render that follows (the strip landing, a new writeParams identity) must not replay it.
    rerender(<FlashToast />)
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('the same flash after the strip landed (flash back to null) fires again', () => {
    const { rerender } = render(<FlashToast />)
    flash = 'soundoff_neighbour_not_served'
    rerender(<FlashToast />)
    flash = null
    rerender(<FlashToast />)
    flash = 'soundoff_neighbour_not_served'
    rerender(<FlashToast />)
    expect(toast.error).toHaveBeenCalledTimes(2)
  })

  it('fires once under StrictMode (the double effect run in dev)', () => {
    flash = 'soundoff_neighbour_not_served'
    render(<StrictMode><FlashToast /></StrictMode>)
    expect(toast.error).toHaveBeenCalledTimes(1)
  })
})
