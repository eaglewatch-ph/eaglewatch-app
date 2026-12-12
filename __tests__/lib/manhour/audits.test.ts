import { describe, it, expect } from 'vitest'
import { deriveAuditState, slaDeadline, isOverdueSLA, groupIntoAudits } from '@/lib/manhour/audits'

describe('deriveAuditState', () => {
  it('awaiting_supervisor when pending + no response', () => {
    expect(deriveAuditState({ status: 'pending', supervisor_response: null })).toBe('awaiting_supervisor')
  })
  it('responded when pending + has response', () => {
    expect(deriveAuditState({ status: 'pending', supervisor_response: 'Guard was on relief' })).toBe('responded')
  })
  it('dispositioned when admin acted', () => {
    for (const s of ['acknowledged', 'exempt', 'escalated', 'resolved', 'auto_resolved'])
      expect(deriveAuditState({ status: s, supervisor_response: null })).toBe('dispositioned')
  })
})

describe('slaDeadline / isOverdueSLA', () => {
  it('deadline = reconciledAt + slaHours', () => {
    expect(slaDeadline('2026-02-10T00:00:00Z', 72)).toBe('2026-02-13T00:00:00.000Z')
  })
  it('overdue when now past deadline and still awaiting', () => {
    expect(isOverdueSLA('2026-02-10T00:00:00Z', 72, 'awaiting_supervisor', new Date('2026-02-14T00:00:00Z'))).toBe(true)
    expect(isOverdueSLA('2026-02-10T00:00:00Z', 72, 'awaiting_supervisor', new Date('2026-02-12T00:00:00Z'))).toBe(false)
    expect(isOverdueSLA('2026-02-10T00:00:00Z', 72, 'responded', new Date('2026-02-14T00:00:00Z'))).toBe(false)
  })
})

describe('groupIntoAudits', () => {
  it('groups violations into one audit per (detachment_id, batch period)', () => {
    const audits = groupIntoAudits(
      [
        { id: 'v1', detachment_id: 'd1', import_batch_id: 'b1', status: 'pending', supervisor_response: null },
        { id: 'v2', detachment_id: 'd1', import_batch_id: 'b1', status: 'acknowledged', supervisor_response: null },
        { id: 'v3', detachment_id: 'd2', import_batch_id: 'b2', status: 'pending', supervisor_response: 'ok' },
      ],
      [
        { id: 'b1', detachment_id: 'd1', period_start: '2026-02-01', period_end: '2026-02-15', dar_reconciled_at: '2026-02-16T00:00:00Z' },
        { id: 'b2', detachment_id: 'd2', period_start: '2026-02-01', period_end: '2026-02-15', dar_reconciled_at: '2026-02-16T00:00:00Z' },
      ],
    )
    expect(audits).toHaveLength(2)
    const a1 = audits.find((a) => a.batchId === 'b1')!
    expect(a1.violations).toHaveLength(2)
    expect(a1.awaitingCount).toBe(1) // v1 awaiting; v2 dispositioned
    expect(a1.isPresent).toBe(true)  // has an awaiting/responded (active) row
  })
})
