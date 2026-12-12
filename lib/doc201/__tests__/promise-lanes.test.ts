import { describe, it, expect } from 'vitest'
import { buildLaneOptions, defaultLane, confirmReceivedInput } from '../promise-lanes'
import type { CopyStatusRow } from '../copy-badges'

const GEN = '11111111-1111-4111-8111-111111111111'
const SUB = '33333333-3333-4333-8333-333333333333'
const row = (o: Partial<CopyStatusRow>): CopyStatusRow => ({
  employee_id: 'e1', guard_name: 'Juan', guard_code: null, detachment_id: 'd1', detachment_name: null, document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI', record_id: 'r1', issue_date: null, expiry_date: '2026-03-01', generation: GEN, is_expired: true,
  soft_state: 'none', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null, promise_source: null,
  promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...o,
})

describe('buildLaneOptions (R9-3)', () => {
  const current = row({})
  const pending = row({ lane: 'pending', submission_id: SUB, generation: null, expiry_date: null })

  it('a pending renewal is the DEFAULT lane, labelled with its submitted day; the current document stays switchable', () => {
    const opts = buildLaneOptions([current, pending], { [SUB]: '2026-11-06T02:00:00Z' })
    expect(opts.map((o) => o.lane)).toEqual(['pending', 'current'])
    expect(defaultLane(opts)?.label).toBe('For the renewal submitted Nov 6, 2026 — pending')
    expect(opts[1].label).toBe('For the current document — expires Mar 1, 2026')
    expect(opts[1].target).toEqual({ kind: 'current', expectedGeneration: GEN })
  })
  it('without a pending renewal the current document is the default', () => {
    expect(defaultLane(buildLaneOptions([current], {}))?.lane).toBe('current')
  })
  it('a submitted day in PHT: 22:00 UTC on 5 Nov is already 6 Nov in Manila', () => {
    expect(buildLaneOptions([pending], { [SUB]: '2026-11-05T22:00:00Z' })[0].label).toContain('Nov 6, 2026')
  })
  it('cancelled lanes and a document-less current lane are not offered', () => {
    expect(buildLaneOptions([row({ lane_state: 'cancelled', lane: 'pending', submission_id: SUB }), row({ generation: null })], {})).toEqual([])
    expect(defaultLane([])).toBeNull()
  })
})

describe('confirmReceivedInput (HR Confirm received from a collected mark)', () => {
  const collected = row({ possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06' })
  it('pre-fills today and "via <supervisor>" on the SAME lane (current: generation CAS)', () => {
    expect(confirmReceivedInput(collected, '2026-11-09')).toEqual({
      employeeId: 'e1', docKey: 'nbi_clearance', action: 'received', receivedOn: '2026-11-09', note: 'via Cruz', expectedReceiptId: null, expectedGeneration: GEN,
    })
  })
  it('pending lane: the submission, no generation', () => {
    const r = confirmReceivedInput({ ...collected, lane: 'pending', submission_id: SUB, generation: null }, '2026-11-09')!
    expect(r.forSubmissionId).toBe(SUB)
    expect(r.expectedGeneration).toBeUndefined()
  })
  it('only a collected mark qualifies', () => {
    expect(confirmReceivedInput(row({ possession: 'with_guard' }), '2026-11-09')).toBeNull()
    expect(confirmReceivedInput({ ...collected, lane_state: 'cancelled' }, '2026-11-09')).toBeNull()
  })
})
