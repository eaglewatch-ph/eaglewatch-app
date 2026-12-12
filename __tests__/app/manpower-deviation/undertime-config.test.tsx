// __tests__/app/manpower-deviation/undertime-config.test.tsx
import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import {
  undertimeColumns,
  undertimeMobileFields,
  undertimeFilterConfig,
  buildUndertimeMetrics,
  type UndertimeRow,
} from '@/app/dashboard/admin/manhour/manpower-deviation/undertime-config'

const baseRow: UndertimeRow = {
  id: 'u1',
  guardId: 'g1',
  guardName: 'Maria Santos',
  guardPhotoUrl: null,
  detachmentId: 'd1',
  detachmentName: 'Inoza',
  workDate: '2026-05-19',
  shift: 'NS',
  prescribedHours: 8,
  actualHours: 6.5,
  shortageHours: 1.5,
  reason: 'Headache, asked permission early',
  reliefArrived: false,
  reviewStatus: 'pending',
  reviewedAt: null,
  reviewerNotes: null,
  reviewerName: null,
  auditNotes: null,
  auditedAt: null,
  auditedByName: null,
  driftStatus: null,
}

describe('undertime-config columns', () => {
  it('renders a single merged card column', () => {
    expect(undertimeColumns.map((c) => c.id)).toEqual(['card'])
  })

  it('card column shows detachment + guard + shift + subtitle', () => {
    const cardCol = undertimeColumns.find((c) => c.id === 'card')!
    const rowWithSubtitle = { ...baseRow, subtitle: 'May 19, 2026 7:00AM - 7:00PM → 5:30PM - 7:00PM (1.5 Hrs)' }
    const { container } = render(<>{cardCol.render(rowWithSubtitle, 0)}</>)
    expect(container.textContent).toContain('Inoza')
    expect(container.textContent).toContain('Maria Santos')
    expect(container.textContent).toContain('NS')
    expect(container.textContent).toContain('1.5 Hrs')
  })
})

describe('undertime-config mobileFields', () => {
  it('has primary + secondary + body + footer all defined', () => {
    expect(undertimeMobileFields.primary(baseRow)).toBeTruthy()
    expect(undertimeMobileFields.secondary(baseRow)).toBeTruthy()
    expect(undertimeMobileFields.body?.(baseRow)).toBeTruthy()
    expect(undertimeMobileFields.footer?.(baseRow)).toBeTruthy()
  })
})

describe('undertime-config filterConfig', () => {
  it('exposes search + detachment picker', () => {
    expect(undertimeFilterConfig.search).toBeDefined()
    expect(undertimeFilterConfig.detachmentPicker).toBeDefined()
  })
})

describe('buildUndertimeMetrics', () => {
  it('3 cards with thresholds matching the Extensions pattern', () => {
    const m = buildUndertimeMetrics({ pendingCount: 0, oldestPendingDays: null, approvedThisWeek: 0 })
    expect(m).toHaveLength(3)
    expect(m[0].tone).toBe('neutral')

    const m2 = buildUndertimeMetrics({ pendingCount: 5, oldestPendingDays: 1, approvedThisWeek: 12 })
    expect(m2[0].tone).toBe('yellow')
    expect(m2[1].tone).toBe('yellow')

    const m3 = buildUndertimeMetrics({ pendingCount: 12, oldestPendingDays: 5, approvedThisWeek: 0 })
    expect(m3[1].tone).toBe('red')
  })

  it('renders Oldest pending value as em-dash when null', () => {
    const m = buildUndertimeMetrics({ pendingCount: 0, oldestPendingDays: null, approvedThisWeek: 0 })
    expect(m[1].value).toBe('—')
  })
})
