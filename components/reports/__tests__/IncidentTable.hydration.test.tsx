import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderToString } from 'react-dom/server'
import IncidentTable, { type IncidentRow } from '../IncidentTable'

// IncidentTable computes "Open Days" / "Days Before Closed" and the
// future-dated flag from a `now` prop that must be server-computed. It used
// to fall back to Date.now() inside daysBetween()/isFutureDated() when the
// caller omitted it, so the server HTML and a guard/SA phone's clock could
// disagree on both the day count and whether the amber "future" chip shows —
// a hydration mismatch (#418).
function row(over: Partial<IncidentRow> & { id: string }): IncidentRow {
  return {
    incident_ref: null,
    risk_category: 'green',
    incident_type: null,
    incident_date: '2026-06-01T02:00:00Z',
    created_at: '2026-06-01T02:00:00Z',
    status: 'unresolved',
    review_status: 'pending',
    is_resolved: false,
    resolved_at: null,
    sa_id: null,
    detachments: null,
    security_assistants: null,
    ...over,
  }
}

const NOW = Date.parse('2026-06-20T00:00:00Z')

describe('IncidentTable hydration safety', () => {
  afterEach(() => vi.useRealTimers())

  it('renders the same markup whatever the device clock says', () => {
    const rows = [row({ id: 'a', created_at: '2026-06-10T00:00:00Z' })]
    const props = { rows, showResolved: false, view: 'table' as const, sortStorageKey: 'test.hydration.v1', now: NOW }
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const a = renderToString(<IncidentTable {...props} />)
    vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
    const b = renderToString(<IncidentTable {...props} />)
    expect(b).toBe(a)
    expect(a).toContain('10 days')
  })

  it('the future-dated chip is driven by `now`, not the device clock', () => {
    const rows = [row({ id: 'a', incident_date: '2026-06-25T00:00:00Z' })]
    const props = { rows, showResolved: false, view: 'table' as const, sortStorageKey: 'test.hydration.v2', now: NOW }
    const withOldClock = renderToString(<IncidentTable {...props} />)
    expect(withOldClock).toContain('future')

    const notFutureAnymore = renderToString(
      <IncidentTable {...props} now={Date.parse('2026-07-01T00:00:00Z')} />,
    )
    expect(notFutureAnymore).not.toContain('future')
  })
})
