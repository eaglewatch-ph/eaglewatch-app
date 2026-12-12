// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import PayrollPrintView from '@/app/dashboard/reports/securityassistant/payroll/print/PayrollPrintView'

const D1 = '2026-11-03', D2 = '2026-11-04'
const day = { mcdo: 0, operation: 0, admin: 0, workedMins: 0 }
const grid = {
  dates: [D1, D2], hours: [], cells: { [D1]: {}, [D2]: {} }, shading: {},
  dailyLedger: { [D1]: day, [D2]: day },
  ledger: { totals: { workedMins: 0, regularMins: 0, otMins: 0, dayOffWorkMins: 0, idleMins: 0, dayOffCount: 0, coverupCount: 0, coverupMins: 0, bucketMins: { mcdo: 0, operation: 0, admin: 0 } } },
} as never
const BASE = { grid, saName: 'Maria Cruz', periodCode: 'P1', startDate: '2026-11-01', endDate: '2026-11-15', reviewStatus: 'pending', submittedAt: '2026-11-04T01:00:00Z' }

beforeEach(() => { window.print = vi.fn() })
afterEach(cleanup)

describe('PayrollPrintView: Reviewed by row', () => {
  it('shows each admin tick (name + time) under its day', () => {
    render(<PayrollPrintView {...BASE} reviewers={{ [D1]: [{ name: 'Ana Reyes', time: 'Nov 4, 9:00 AM' }, { name: 'Ben Cruz', time: 'Nov 4, 11:00 AM' }], [D2]: [] }} />)
    expect(screen.getByText('Reviewed by')).toBeTruthy()
    expect(screen.getByText(/Ana Reyes/)).toBeTruthy()
    expect(screen.getByText(/Ben Cruz/)).toBeTruthy()
    expect(screen.getByText(/Nov 4, 9:00 AM/)).toBeTruthy()
  })
  it('no row at all when the prop is absent (the SA and non-elevated viewers)', () => {
    render(<PayrollPrintView {...BASE} />)
    expect(screen.queryByText('Reviewed by')).toBeNull()
  })
  it('an unreadable record says so', () => {
    render(<PayrollPrintView {...BASE} reviewers={null} />)
    expect(screen.getByText('Reviewed by')).toBeTruthy()
    expect(screen.getByText('Reviewer record unavailable')).toBeTruthy()
  })
})
