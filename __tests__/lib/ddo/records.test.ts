import { describe, it, expect } from 'vitest'
import { buildDdoRecordRows, type DdoRecordInput } from '@/lib/ddo/records'

const nameByDet = { d1: 'Alpha', d2: 'Bravo' }
const nameByActor = { u1: 'Vokan Zirel' }

const recs: DdoRecordInput[] = [
  { id: 'a-new', detachment_id: 'd1', ddo_no: '2026-06-10-1', period_start: '2026-06-01', period_end: '2026-06-30', period_label: 'June 01–30, 2026', issued_date: '2026-06-10', voided_at: null, void_reason: null, generated_by: 'u1', generated_at: '2026-06-10T02:00:00Z' },
  { id: 'a-old', detachment_id: 'd1', ddo_no: '2026-06-01-1', period_start: '2026-06-01', period_end: '2026-06-30', period_label: 'June 01–30, 2026', issued_date: '2026-06-01', voided_at: null, void_reason: null, generated_by: 'u1', generated_at: '2026-06-01T02:00:00Z' },
  { id: 'a-void', detachment_id: 'd1', ddo_no: '2026-05-01-1', period_start: '2026-05-01', period_end: '2026-05-31', period_label: 'May', issued_date: '2026-05-01', voided_at: '2026-05-02T00:00:00Z', void_reason: 'wrong roster', generated_by: 'u1', generated_at: '2026-05-01T02:00:00Z' },
  { id: 'b-cur', detachment_id: 'd2', ddo_no: '2026-06-05-1', period_start: '2026-06-01', period_end: '2026-06-30', period_label: 'June 01–30, 2026', issued_date: '2026-06-05', voided_at: null, void_reason: null, generated_by: null, generated_at: '2026-06-05T02:00:00Z' },
]

describe('buildDdoRecordRows', () => {
  const rows = buildDdoRecordRows(recs, nameByDet, nameByActor)
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))

  it('newest non-voided per (detachment, period) is current', () => {
    expect(byId['a-new'].status).toBe('current')
    expect(byId['b-cur'].status).toBe('current')
  })
  it('older non-voided of the same period is superseded', () => {
    expect(byId['a-old'].status).toBe('superseded')
  })
  it('voided record is voided and keeps its reason', () => {
    expect(byId['a-void'].status).toBe('voided')
    expect(byId['a-void'].voidReason).toBe('wrong roster')
  })
  it('resolves detachment + actor names, null actor stays null', () => {
    expect(byId['a-new'].detachmentName).toBe('Alpha')
    expect(byId['a-new'].generatedBy).toBe('Vokan Zirel')
    expect(byId['b-cur'].generatedBy).toBeNull()
  })
  it('sorted newest-first by generated_at', () => {
    expect(rows.map((r) => r.id)).toEqual(['a-new', 'b-cur', 'a-old', 'a-void'])
  })
})
