import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { SaTable } from '../SaTable'
import { GuardTable } from '../GuardTable'
import { DEFAULT_TARGETS } from '@/lib/uir-stats/targets'
import type { UirStatsResult } from '@/lib/uir-stats/types'

const sa = (over = {}) => ({ sa_id: 's1', sa: 'Cruz', n: 40, pending: 5, approved: 30, rejected: 5, decided: 35,
  within_24h: 30, sites: 3, median_h: 6, guard_days: 100, guard_days_ge2: 60, ...over })
const guard = (over = {}) => ({ guard_id: 'g1', guard_code: 'EW-001', guard: 'Dela Cruz', site: 'McDo Camarin',
  n: 20, rejected: 1, with_photo: 18, guard_days: 20, per_duty_day: 1, ...over })

function res(over: Record<string, unknown> = {}): UirStatsResult {
  return {
    kpis: { total: 100 },
    by_sa: [sa(), sa({ sa_id: 's2', sa: 'Reyes', n: 60, pending: 80 })],
    by_reviewer: [],
    guards: { most_filed: [guard()], most_rejected: [guard({ guard_id: 'g2', guard_code: 'EW-002', rejected: 7 })],
      below_2: [guard({ guard_id: 'g3', guard_code: 'EW-003', n: 5, guard_days: 20, per_duty_day: 0.25 })] },
    ...over,
  } as unknown as UirStatsResult
}
const noop = () => {}

describe('SaTable', () => {
  it('renders a row per SA and flags the one over the pending target', () => {
    render(<SaTable result={res()} targets={DEFAULT_TARGETS} isAdmin showTable={false} onToggleTable={noop} />)
    expect(screen.getByTestId('sa-row-s1').getAttribute('data-over')).toBe('false')
    expect(screen.getByTestId('sa-row-s2').getAttribute('data-over')).toBe('true')
  })

  it('sorts by a clicked column and exposes aria-sort', () => {
    render(<SaTable result={res()} targets={DEFAULT_TARGETS} isAdmin showTable={false} onToggleTable={noop} />)
    const header = screen.getByRole('columnheader', { name: /pending/i })
    fireEvent.click(screen.getByRole('button', { name: /pending/i }))
    expect(header.getAttribute('aria-sort')).toBe('descending')
  })

  it('hides the reviewer table for a non-admin', () => {
    const withReviewers = res({ by_reviewer: [{ reviewer_id: 'r1', reviewer: 'Admin One', decided: 10, approved: 9, rejected: 1, within_24h: 8, median_h: 3 }] })
    render(<SaTable result={withReviewers} targets={DEFAULT_TARGETS} isAdmin={false} showTable={false} onToggleTable={noop} />)
    expect(screen.queryByTestId('reviewer-row-r1')).toBeNull()
  })

  it('renders a hidden reviewer name as "Reviewer" rather than blank', () => {
    const hidden = res({ by_reviewer: [{ reviewer_id: 'r1', reviewer: null, decided: 10, approved: 9, rejected: 1, within_24h: 8, median_h: 3 }] })
    render(<SaTable result={hidden} targets={DEFAULT_TARGETS} isAdmin showTable={false} onToggleTable={noop} />)
    expect(screen.getByTestId('reviewer-row-r1').textContent).toContain('Reviewer')
  })
})

describe('GuardTable', () => {
  it('starts on "most filed" and switches tab', () => {
    render(<GuardTable result={res()} showTable={false} onToggleTable={noop} />)
    expect(screen.getByTestId('guard-row-g1')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: /below two a day/i }))
    expect(screen.getByTestId('guard-row-g3')).toBeTruthy()
    expect(screen.queryByTestId('guard-row-g1')).toBeNull()
  })

  it('falls back to the guard code when the name is hidden', () => {
    const r = res({ guards: { ...res().guards, most_filed: [guard({ guard: null })] } })
    render(<GuardTable result={r} showTable={false} onToggleTable={noop} />)
    expect(screen.getByTestId('guard-row-g1').textContent).toContain('EW-001')
  })
})
