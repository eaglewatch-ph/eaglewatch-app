// __tests__/app/manpower-deviation/unmanned-config.test.tsx
import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import {
  unmannedColumns,
  unmannedMobileFields,
  unmannedFilterConfig,
  buildUnmannedMetrics,
  type UnmannedRow,
} from '@/app/dashboard/admin/manhour/manpower-deviation/unmanned-config'

const baseRow: UnmannedRow = {
  id: 'um1',
  detachmentId: 'd1',
  detachmentName: 'Inoza',
  clientName: 'McDonalds',
  workDate: '2026-05-19',
  shift: 'DS',
  expectedCount: 3,
  actualCount: 1,
  reviewStatus: 'pending',
  reviewedAt: null,
  reviewerNotes: null,
  reviewerName: null,
  auditNotes: null,
  auditedAt: null,
  auditedByName: null,
  driftStatus: null,
}

describe('unmanned-config columns', () => {
  it('renders a single merged card column', () => {
    expect(unmannedColumns.map((c) => c.id)).toEqual(['card'])
  })

  it('card column shows detachment + shift + coverage + subtitle', () => {
    const cardCol = unmannedColumns.find((c) => c.id === 'card')!
    const rowWithSubtitle = { ...baseRow, subtitle: 'May 19, 2026 6:00AM - 6:00PM (12 Hrs)' }
    const { container } = render(<>{cardCol.render(rowWithSubtitle, 0)}</>)
    expect(container.textContent).toContain('Inoza')
    expect(container.textContent).toContain('DS')
    expect(container.textContent).toContain('1/3')
    expect(container.textContent).toMatch(/-2/)   // expected 3 − actual 1
  })
})

describe('unmanned-config mobileFields', () => {
  it('has primary + secondary + body all defined', () => {
    expect(unmannedMobileFields.primary(baseRow)).toBeTruthy()
    expect(unmannedMobileFields.secondary(baseRow)).toBeTruthy()
    expect(unmannedMobileFields.body?.(baseRow)).toBeTruthy()
  })
})

describe('unmanned-config filterConfig', () => {
  it('exposes search + detachment picker', () => {
    expect(unmannedFilterConfig.search).toBeDefined()
    expect(unmannedFilterConfig.detachmentPicker).toBeDefined()
  })
})

describe('buildUnmannedMetrics', () => {
  it('3 cards with thresholds matching the Extensions/Undertime pattern', () => {
    const m = buildUnmannedMetrics({ pendingCount: 0, oldestPendingDays: null, approvedThisWeek: 0 })
    expect(m).toHaveLength(3)
    expect(m[0].tone).toBe('neutral')

    const m2 = buildUnmannedMetrics({ pendingCount: 5, oldestPendingDays: 1, approvedThisWeek: 12 })
    expect(m2[0].tone).toBe('yellow')
    expect(m2[1].tone).toBe('yellow')

    const m3 = buildUnmannedMetrics({ pendingCount: 12, oldestPendingDays: 5, approvedThisWeek: 0 })
    expect(m3[1].tone).toBe('red')
  })

  it('renders Oldest pending value as em-dash when null', () => {
    const m = buildUnmannedMetrics({ pendingCount: 0, oldestPendingDays: null, approvedThisWeek: 0 })
    expect(m[1].value).toBe('—')
  })
})
