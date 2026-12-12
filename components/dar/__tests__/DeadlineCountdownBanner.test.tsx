// components/dar/__tests__/DeadlineCountdownBanner.test.tsx
//
// The banner is rendered on the server AND hydrated on a supervisor's phone.
// Its FIRST render must depend only on the `nowMs` prop — never the device
// clock — or a skewed phone clock fails hydration (#418). The ticking state
// only advances after mount via the 30s interval.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderToString } from 'react-dom/server'
import { DeadlineCountdownBanner } from '../DeadlineCountdownBanner'

// No duty windows configured → deadline falls back to PHT midnight of the day
// after workDate (2026-09-11T00:00 PHT = 2026-09-10T16:00Z) + 120 minutes =
// 2026-09-10T18:00Z.
const PROPS = {
  workDate: '2026-09-10',
  deadlineMinutes: 120,
  dutyWindows: null,
  nowMs: Date.parse('2026-09-10T04:00:00Z'), // 14h before the deadline
}

describe('DeadlineCountdownBanner', () => {
  afterEach(() => vi.useRealTimers())

  it('renders the same markup whatever the device clock says', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-10T04:00:00Z'))
    const a = renderToString(<DeadlineCountdownBanner {...PROPS} />)
    vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
    const b = renderToString(<DeadlineCountdownBanner {...PROPS} />)
    expect(b).toBe(a)
    expect(a).toContain('Deadline in 14h 0m')
  })

  it('reflects a nowMs already past the deadline, regardless of the real clock', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2030-01-01T00:00:00Z'))
    const html = renderToString(
      <DeadlineCountdownBanner {...PROPS} nowMs={Date.parse('2026-09-10T19:00:00Z')} />,
    )
    expect(html).toContain('Past deadline by 1h 0m')
  })

  it('no deadline configured renders nothing', () => {
    const html = renderToString(<DeadlineCountdownBanner {...PROPS} deadlineMinutes={null} />)
    expect(html).toBe('')
  })
})
