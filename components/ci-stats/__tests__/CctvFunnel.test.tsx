/** @vitest-environment jsdom */
// `form` and `given` are independent booleans, not nested in each other, so a step's
// share must read against `requested` (the population that entered the funnel) rather
// than "of the previous step" -- dividing 3 given by 1 form used to print 300 %.
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { CctvFunnel } from '../CctvFunnel'
import type { CiStatsResult } from '@/lib/ci-stats/types'

type Cctv = Pick<CiStatsResult['cctv'], 'funnel' | 'lag_form_p50_d' | 'lag_given_p50_d' | 'unknown_dates' | 'given_no_form' | 'by_type'>

function cctv(over: Partial<Cctv['funnel']> = {}, givenNoFormCount = 0): Cctv {
  return {
    funnel: { requested: 4, form: 1, given: 3, requested_form: 1, requested_given: 1, ...over },
    lag_form_p50_d: 1, lag_given_p50_d: 2, unknown_dates: 0,
    given_no_form: Array.from({ length: givenNoFormCount }, (_, i) => ({ id: String(i), ref: null, site: null, detachment_id: null })),
    by_type: [],
  }
}
const noop = () => {}

describe('CctvFunnel', () => {
  it('never shows a percentage above 100 %, reading every share against requested', () => {
    render(<CctvFunnel cctv={cctv({}, 2)} showTable={false} onToggleTable={noop} />)
    const pcts = screen.getAllByText(/%/).map((el) => el.textContent ?? '')
    for (const t of pcts) {
      const m = t.match(/([\d.]+)\s*%/)
      if (m) expect(Number(m[1])).toBeLessThanOrEqual(100)
    }
    // form: 1 of 4 requested = 25 %; given: 1 (requested_given) of 4 requested = 25 %,
    // NOT 3 of 1 (300 %, the pre-fix bug against the un-nested `form`/`given` pair).
    expect(screen.getAllByText('25.0 % of requests').length).toBe(2)
  })

  it('states both anomaly counts -- given with no form, and given with no logged request', () => {
    render(<CctvFunnel cctv={cctv({}, 2)} showTable={false} onToggleTable={noop} />)
    // given_no_form.length = 2; given (3) - requested_given (1) = 2 given with no request.
    // The sr-only summary repeats the same sentence -- one derivation, more than one
    // reader -- so both readers must show it, hence getAllByText rather than getByText.
    expect(screen.getAllByText(/2 given with no form on file/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/2 given with no logged request/).length).toBeGreaterThan(0)
  })

  // ONE NUMERATOR. The bar was drawn from the INDEPENDENT count (`f.given` — every
  // hand-over) while the label beside it was computed from the NESTED one
  // (`requested_given`), so this exact fixture — 4 requested, 3 given, 1 of them
  // requested — filled the bar to 75 % next to a label reading 25 %.
  it('draws every bar from the same count its own label is computed from', () => {
    const { container } = render(<CctvFunnel cctv={cctv({}, 2)} showTable={false} onToggleTable={noop} />)
    const widths = Array.from(container.querySelectorAll<HTMLElement>('[style*="width"]')).map((el) => el.style.width)
    expect(widths).toEqual(['100%', '25%', '25%'])
    // ...and the bold count on the row is that same nested number, not 3.
    expect(screen.queryByText('3')).toBeNull()
  })

  // The symmetric anomaly, never surfaced before: with both stated, every independent
  // total is reconstructable from the funnel the reader can see.
  it('states a form with no logged request behind it', () => {
    render(<CctvFunnel cctv={cctv({ requested: 4, form: 3, given: 1, requested_form: 1, requested_given: 1 })} showTable={false} onToggleTable={noop} />)
    expect(screen.getAllByText(/2 forms with no logged request/).length).toBeGreaterThan(0)
  })

  it('says nothing about anomalies when both counts are zero', () => {
    render(<CctvFunnel cctv={cctv({ requested: 4, form: 4, given: 4, requested_form: 4, requested_given: 4 }, 0)} showTable={false} onToggleTable={noop} />)
    expect(screen.queryByText(/given with no/)).toBeNull()
  })
})
