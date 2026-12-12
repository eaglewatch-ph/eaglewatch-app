import { describe, it, expect } from 'vitest'
import { saEffectLine, toSaEffectCells, PREVIEW_REASON, type SaEffectCell } from '@/lib/sa-payroll/corrections/sa-preview'

const CELL: SaEffectCell = { periodStart: '2026-09-26', periodEnd: '2026-10-10', periodCode: '0926', openBefore: 2, openAfter: 0, workedMinsBefore: 100, workedMinsAfter: 790 }

describe('toSaEffectCells', () => {
  it('keeps exactly the seven SA-safe fields and drops everything else', () => {
    const dirty = { ...CELL, fingerprint: 'fp', reviewerNote: 'secret', otherSa: 'x' } as unknown as SaEffectCell
    expect(toSaEffectCells([dirty])).toEqual([CELL])
    expect(Object.keys(toSaEffectCells([dirty])[0]).sort()).toEqual(
      ['openAfter', 'openBefore', 'periodCode', 'periodEnd', 'periodStart', 'workedMinsAfter', 'workedMinsBefore'])
  })
})

describe('saEffectLine', () => {
  it('words incomplete duties and signed hours (sign chosen after rounding)', () => {
    expect(saEffectLine(CELL)).toBe('0926: incomplete duties 2 → 0, hours +11.5 h')
    expect(saEffectLine({ ...CELL, workedMinsAfter: 100 })).toBe('0926: incomplete duties 2 → 0, hours unchanged')
    expect(saEffectLine({ ...CELL, workedMinsAfter: 99 })).toBe('0926: incomplete duties 2 → 0, hours unchanged') // -1 min rounds to 0.0, never "−0.0 h"
    expect(saEffectLine({ ...CELL, workedMinsAfter: 40 })).toBe('0926: incomplete duties 2 → 0, hours −1.0 h')
  })
  it('falls back to the dates when the period has no code', () => {
    expect(saEffectLine({ ...CELL, periodCode: null })).toBe('2026-09-26 to 2026-10-10: incomplete duties 2 → 0, hours +11.5 h')
  })
  it('PREVIEW_REASON is a non-empty constant (the rules refuse a blank reason)', () => {
    expect(PREVIEW_REASON.trim().length).toBeGreaterThan(0)
  })
})
