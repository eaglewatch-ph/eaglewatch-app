/** @vitest-environment jsdom */
// Regression: both cards passed a timestamptz to formatDatePHT, which appends
// 'T12:00:00Z' to its argument — so "2026-08-01T02:14:00+00:00" became the
// unparsable "2026-08-01T02:14:00+00:00T12:00:00Z" and every row rendered the
// literal text "Invalid Date", on desktop, on phones and in the table twin.
// sa_critical_incidents.cctv_requested_at and .resolved_at are both timestamptz
// (confirmed against the live catalog), so formatTimestampDatePHT is the fix.
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { CctvOutstanding } from '../CctvOutstanding'
import { ByResolverTable } from '../ByResolverTable'

const noop = () => {}

describe('CI stats cards render timestamptz columns as real dates', () => {
  it('CctvOutstanding — chart body and table twin', () => {
    const rows = [{
      id: 'c1', ref: 'CI-1', site: 'Ayala', detachment_id: 'd1', stage: 'open' as const,
      requested_at: '2026-08-01T02:14:00+00:00', days_since: 41, form: false,
    }]
    const { rerender } = render(<CctvOutstanding rows={rows} showTable={false} onToggleTable={noop} />)
    expect(screen.queryAllByText(/Invalid Date/)).toHaveLength(0)
    expect(screen.getAllByText(/August 1, 2026/).length).toBeGreaterThan(0)

    rerender(<CctvOutstanding rows={rows} showTable onToggleTable={noop} />)
    expect(screen.queryAllByText(/Invalid Date/)).toHaveLength(0)
    expect(screen.getAllByText(/August 1, 2026/).length).toBeGreaterThan(0)
  })

  it('ByResolverTable — chart body and table twin', () => {
    const rows = [{
      user_id: 'u1', name: 'A. Cruz', resolved: 3, p50_d: 2.5,
      within_target: 2, owned_now: 1, last_resolved: '2026-08-01T02:14:00+00:00',
    }]
    const { rerender } = render(<ByResolverTable rows={rows} onPickResolver={noop} showTable={false} onToggleTable={noop} />)
    expect(screen.queryAllByText(/Invalid Date/)).toHaveLength(0)
    expect(screen.getAllByText(/August 1, 2026/).length).toBeGreaterThan(0)

    rerender(<ByResolverTable rows={rows} onPickResolver={noop} showTable onToggleTable={noop} />)
    expect(screen.queryAllByText(/Invalid Date/)).toHaveLength(0)
    expect(screen.getAllByText(/August 1, 2026/).length).toBeGreaterThan(0)
  })
})
