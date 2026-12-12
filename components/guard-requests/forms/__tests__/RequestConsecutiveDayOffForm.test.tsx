// components/guard-requests/forms/__tests__/RequestConsecutiveDayOffForm.test.tsx
//
// `date_submitted` defaults from a server-provided `today` (via
// <TodayProvider>, lib/datetime/today-context.tsx) rather than a direct
// todayPHT() / Date.now() read at render time — a guard's phone clock can be
// skewed, so the value a real record gets must come from the server, not the
// device. This is the clock-render guard's R1 rule in reverse: proof the fix
// actually holds, the way CardFreshness.test.tsx and RetroGateBanner.test.tsx
// prove their own hydration-safe renders.
//
// Heavy decision-support panels (GuardDetailsPanel, DetachmentDetailsPanel)
// and the uploader call server actions on mount — mocked out, same shape as
// DARMobileCards.autosave.test.tsx's EmployeePicker mock, so this test stays
// about the date default and nothing else.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import RequestConsecutiveDayOffForm from '../RequestConsecutiveDayOffForm'
import { TodayProvider } from '@/lib/datetime/today-context'

vi.mock('@/lib/guard-requests/actions', () => ({
  submitGuardRequest: vi.fn(),
  resubmitFlaggedRequest: vi.fn(),
}))
vi.mock('@/components/guard-requests/forms/shared/GuardDetailsPanel', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/shared/DetachmentDetailsPanel', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))

const baseProps = {
  guardId: 'g1',
  userId: 'u1',
  guardName: 'Juan Dela Cruz',
  guardCode: 'GC-1',
  detachmentId: 'd1',
  detachmentLabel: 'McDonald\'s Ortigas',
  allowsConsecDo: true,
  onClose: () => {},
  onSuccess: () => {},
}

/** The form's first `input[type="date"]` — "Date submitted", no htmlFor. */
function dateSubmittedInput(container: HTMLElement): HTMLInputElement {
  return container.querySelectorAll<HTMLInputElement>('input[type="date"]')[0]
}

describe('<RequestConsecutiveDayOffForm> date_submitted default', () => {
  afterEach(() => vi.useRealTimers())

  it('seeds from the injected `today`, ignoring the device clock', () => {
    vi.useFakeTimers()
    // Device clock says 2027-03-15 — far from the server-computed `today`
    // below. A todayPHT()/Date.now() read in the useState initializer would
    // seed 2027-03-15; the fix must seed 2026-06-01 regardless.
    vi.setSystemTime(new Date('2027-03-15T04:00:00Z'))

    const { container } = render(
      <TodayProvider today="2026-06-01" nowMs={Date.parse('2026-06-01T04:00:00Z')}>
        <RequestConsecutiveDayOffForm {...baseProps} />
      </TodayProvider>,
    )

    expect(dateSubmittedInput(container).value).toBe('2026-06-01')
  })

  it('renders the same initial value whatever the device clock says, for a fixed `today`', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const a = render(
      <TodayProvider today="2026-09-30" nowMs={Date.parse('2026-09-30T04:00:00Z')}>
        <RequestConsecutiveDayOffForm {...baseProps} />
      </TodayProvider>,
    )
    expect(dateSubmittedInput(a.container).value).toBe('2026-09-30')
    a.unmount()

    vi.setSystemTime(new Date('2030-12-31T23:59:59Z'))
    const b = render(
      <TodayProvider today="2026-09-30" nowMs={Date.parse('2026-09-30T04:00:00Z')}>
        <RequestConsecutiveDayOffForm {...baseProps} />
      </TodayProvider>,
    )
    expect(dateSubmittedInput(b.container).value).toBe('2026-09-30')
  })

  it('throws outside <TodayProvider> rather than silently reading the device clock', () => {
    // Suppress the expected React error-boundary console.error noise.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<RequestConsecutiveDayOffForm {...baseProps} />)).toThrow(
      /useToday\(\) called outside <TodayProvider>/,
    )
    spy.mockRestore()
  })
})
