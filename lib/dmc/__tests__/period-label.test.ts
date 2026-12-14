import { describe, it, expect } from 'vitest'
import { dmcPeriodLabel, dmcPeriodLabelOf } from '../period-label'

describe('dmc period label (signing email and signing portal)', () => {
  // FAILS IF the portal and the email word one period differently: the client opens the link from the email and sees other text.
  it('names the period by its dates, in the exact words the signing email uses', () => {
    expect(dmcPeriodLabel('2026-11-26', '2026-12-10')).toBe('Nov 26, 2026 – Dec 10, 2026')
  })

  // FAILS IF the portal prints a stored free-text period code (PAYMENT-OVERDUE) or a label from one document only when several are listed.
  it('spans every listed sheet (earliest start to latest end) and gives null when no sheet has dates', () => {
    expect(dmcPeriodLabelOf([
      { period_start: '2026-11-26', period_end: '2026-12-10' },
      { period_start: '2026-11-26', period_end: '2026-12-10' },
    ])).toBe('Nov 26, 2026 – Dec 10, 2026')
    expect(dmcPeriodLabelOf([
      { period_start: '2026-12-11', period_end: '2026-12-25' },
      { period_start: '2026-11-26', period_end: '2026-12-10' },
    ])).toBe('Nov 26, 2026 – Dec 25, 2026')
    expect(dmcPeriodLabelOf([{ period_start: null, period_end: null }])).toBeNull()
    expect(dmcPeriodLabelOf([])).toBeNull()
  })
})
