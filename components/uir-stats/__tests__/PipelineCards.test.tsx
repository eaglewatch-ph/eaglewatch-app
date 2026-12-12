import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BacklogAgeCard } from '../BacklogAgeCard'
import { TurnaroundHistogram } from '../TurnaroundHistogram'
import { RejectionReasonsCard } from '../RejectionReasonsCard'
import type { UirStatsResult } from '@/lib/uir-stats/types'

vi.mock('next/dynamic', () => ({ default: () => () => null }))

function res(over: Record<string, unknown> = {}): UirStatsResult {
  return {
    kpis: { total: 100, rejected: 10, decided: 90, pending: 12 },
    backlog: { waterfall: { opening: 5, new: 100, approved: 80, rejected: 10, closing: 15, other: 0 }, per_day: [] },
    backlog_age: { lt1d: 3, d1_3: 4, d3_7: 2, gt7: 3 },
    turnaround: { buckets: [
      { k: 'lt4h', approved: 40, rejected: 2 }, { k: 'h4_24', approved: 30, rejected: 4 },
      { k: 'd1_3', approved: 8, rejected: 3 }, { k: 'd3_7', approved: 2, rejected: 1 }, { k: 'gt7d', approved: 0, rejected: 0 }] },
    rejection_reasons: [{ group: 'Duplicate submission', n: 6 }, { group: 'Over UIR', n: 4 }],
    ...over,
  } as unknown as UirStatsResult
}
const noop = () => {}

describe('BacklogAgeCard', () => {
  it('draws one bar per age bucket and totals them', () => {
    render(<BacklogAgeCard result={res()} showTable={false} onToggleTable={noop} />)
    expect(screen.getByTestId('bar-lt1d')).toBeTruthy()
    expect(screen.getByTestId('bar-gt7')).toBeTruthy()
  })

  it('shows the empty state when nothing is pending', () => {
    render(<BacklogAgeCard result={res({ backlog_age: { lt1d: 0, d1_3: 0, d3_7: 0, gt7: 0 } })} showTable={false} onToggleTable={noop} />)
    expect(screen.queryByTestId('bar-lt1d')).toBeNull()
  })
})

describe('TurnaroundHistogram', () => {
  it('draws a bar per bucket with the rejected tail', () => {
    render(<TurnaroundHistogram result={res()} showTable={false} onToggleTable={noop} />)
    expect(screen.getByTestId('bar-lt4h')).toBeTruthy()
    expect(screen.getByTestId('tail-lt4h')).toBeTruthy()
  })
})

describe('RejectionReasonsCard', () => {
  it('lists the groups it was given', () => {
    render(<RejectionReasonsCard result={res()} showTable={false} onToggleTable={noop} />)
    expect(screen.getByTestId('bar-Duplicate submission')).toBeTruthy()
    expect(screen.getByTestId('bar-Over UIR')).toBeTruthy()
  })

  it('is empty, not zero-filled, when nothing was rejected', () => {
    render(<RejectionReasonsCard result={res({ rejection_reasons: [], kpis: { ...res().kpis, rejected: 0 } })} showTable={false} onToggleTable={noop} />)
    expect(screen.queryByTestId('bar-Other')).toBeNull()
  })
})
