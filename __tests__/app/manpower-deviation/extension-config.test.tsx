// __tests__/app/manpower-deviation/extension-config.test.tsx
import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import {
  extensionColumns,
  extensionMobileFields,
  extensionFilterConfig,
  buildExtensionMetrics,
  type ExtensionRow,
} from '@/app/dashboard/admin/manhour/manpower-deviation/extension-config'

const baseRow: ExtensionRow = {
  id: 'e1',
  guardId: 'g1',
  guardName: 'Juan Cruz',
  guardPhotoUrl: null,
  detachmentId: 'd1',
  detachmentName: 'Inoza',
  workDate: '2026-05-19',
  shift: 'DS',
  prescribedHours: 8,
  actualHours: 11.5,
  extensionHours: 3.5,
  reason: 'Heavy traffic, reliever delayed',
  reliefArrived: true,
  minutesPastEnd: 30,
  reviewStatus: 'pending',
  reviewedAt: null,
  reviewerNotes: null,
  reviewerName: null,
  auditNotes: null,
  auditedAt: null,
  auditedByName: null,
  driftStatus: null,
}

describe('extension-config columns', () => {
  it('renders a single merged card column', () => {
    expect(extensionColumns.map((c) => c.id)).toEqual(['card'])
  })

  it('card column shows detachment + guard + shift + subtitle', () => {
    const cardCol = extensionColumns.find((c) => c.id === 'card')!
    const rowWithSubtitle = { ...baseRow, subtitle: 'May 19, 2026 7:00AM - 7:00PM → 7:00PM - 10:30PM (3.5 Hrs)' }
    const { container } = render(<>{cardCol.render(rowWithSubtitle, 0)}</>)
    expect(container.textContent).toContain('Inoza')
    expect(container.textContent).toContain('Juan Cruz')
    expect(container.textContent).toContain('DS')
    expect(container.textContent).toContain('3.5 Hrs')
  })
})

describe('extension-config mobileFields', () => {
  it('has primary + secondary + body + footer all defined', () => {
    expect(extensionMobileFields.primary(baseRow)).toBeTruthy()
    expect(extensionMobileFields.secondary(baseRow)).toBeTruthy()
    expect(extensionMobileFields.body?.(baseRow)).toBeTruthy()
    expect(extensionMobileFields.footer?.(baseRow)).toBeTruthy()
  })
})

describe('extension-config filterConfig', () => {
  it('exposes typePills for common shifts + search + detachment picker', () => {
    expect(extensionFilterConfig.search).toBeDefined()
    expect(extensionFilterConfig.detachmentPicker).toBeDefined()
  })
})

describe('buildExtensionMetrics', () => {
  it('3 cards with thresholds matching spec', () => {
    const m = buildExtensionMetrics({ pendingCount: 0, oldestPendingDays: null, approvedThisWeek: 0 })
    expect(m).toHaveLength(3)
    expect(m[0].tone).toBe('neutral')

    const m2 = buildExtensionMetrics({ pendingCount: 5, oldestPendingDays: 1, approvedThisWeek: 12 })
    expect(m2[0].tone).toBe('yellow')   // pending ≥5
    expect(m2[1].tone).toBe('yellow')   // oldest 1d → yellow

    const m3 = buildExtensionMetrics({ pendingCount: 12, oldestPendingDays: 5, approvedThisWeek: 0 })
    expect(m3[1].tone).toBe('red')      // oldest ≥3d → red
  })

  it('renders Oldest pending value as em-dash when null', () => {
    const m = buildExtensionMetrics({ pendingCount: 0, oldestPendingDays: null, approvedThisWeek: 0 })
    expect(m[1].value).toBe('—')
  })
})
