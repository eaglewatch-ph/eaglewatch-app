import { describe, it, expect } from 'vitest'
import {
  buildCaseHistory,
  buildAllCaseHistories,
  anyOpenCaseBounced,
  reasonLabel,
  caseStatusLabel,
  noticeOrdinal,
  type RawCase,
} from './profile-history'

function rawCase(over: Partial<RawCase> = {}): RawCase {
  return {
    id: 'c1',
    current_notice_sequence: 0,
    reason: null,
    reason_clause: null,
    last_duty_date: null,
    ao_control_no: null,
    detection_reason: null,
    hold_state: null,
    confirmed_at: null,
    closed_at: null,
    closing_movement_id: null,
    outcome: null,
    created_at: '2026-06-01T00:00:00Z',
    awol_notices: [],
    ...over,
  }
}

describe('reasonLabel', () => {
  it('prefers the free-text clause, then maps known reasons, else null', () => {
    expect(reasonLabel({ reason: 'sick_leave', reason_clause: 'hospitalised' })).toBe('hospitalised')
    expect(reasonLabel({ reason: 'emergency_leave', reason_clause: null })).toBe('Emergency leave')
    expect(reasonLabel({ reason: null, reason_clause: null })).toBeNull()
    expect(reasonLabel({ reason: 'weird_code', reason_clause: null })).toBe('weird code')
  })
})

describe('caseStatusLabel', () => {
  it('labels closed, hold, notice-sent, confirmed, and unverified states', () => {
    expect(caseStatusLabel(rawCase({ closed_at: 'x', outcome: 'permanent' }))).toBe('Closed — permanent')
    expect(caseStatusLabel(rawCase({ hold_state: 'dmc_hold' }))).toBe('Open — dmc hold')
    expect(caseStatusLabel(rawCase({ confirmed_at: 'x', current_notice_sequence: 2, hold_state: 'eligible' }))).toBe('Open — notice 2nd sent')
    expect(caseStatusLabel(rawCase({ confirmed_at: 'x', current_notice_sequence: 0, hold_state: 'eligible' }))).toBe('Open — confirmed')
    expect(caseStatusLabel(rawCase())).toBe('Open — unverified')
  })
})

describe('noticeOrdinal', () => {
  it('maps 1-4 and falls back to the number', () => {
    expect(noticeOrdinal(1)).toBe('1st')
    expect(noticeOrdinal(4)).toBe('4th')
    expect(noticeOrdinal(9)).toBe('9')
  })
})

describe('buildCaseHistory', () => {
  it('sorts notices by sequence and maps every field', () => {
    const h = buildCaseHistory(rawCase({
      confirmed_at: '2026-06-03T00:00:00Z',
      current_notice_sequence: 2,
      hold_state: 'eligible',
      awol_notices: [
        { sequence: 2, date_sent: '2026-06-12', registry_receipt_no: '5678', delivery_status: 'mailed', pdf_path: 'b/c/2.pdf', proof_path: null, address_snapshot: 'B', returned_at: null, returned_reason: null, returned_resolution: null, resolution_note: null, resolved_at: null, resolved_by: null, awol_notice_remails: [] },
        { sequence: 1, date_sent: '2026-06-05', registry_receipt_no: '1234', delivery_status: 'returned', pdf_path: 'b/c/1.pdf', proof_path: 'b/c/p1.pdf', address_snapshot: 'A', returned_at: '2026-06-10', returned_reason: 'moved out', returned_resolution: 'remailed', resolution_note: null, resolved_at: null, resolved_by: null, awol_notice_remails: [
          { id: 'r1', batch_id: 'bb', requested_at: '2026-06-11T00:00:00Z', remailed_at: '2026-06-13', registry_receipt_no: '9012', pdf_path: 'b/c/1r.pdf', address_snapshot: 'C' },
        ] },
      ],
    }))
    expect(h.isOpen).toBe(true)
    expect(h.statusLabel).toBe('Open — notice 2nd sent')
    expect(h.notices.map((n) => n.sequence)).toEqual([1, 2])
    expect(h.notices[0].deliveryStatus).toBe('returned')
    expect(h.notices[0].cycles).toHaveLength(1)
    expect(h.notices[0].cycles[0].registryReceiptNo).toBe('9012')
    expect(h.notices[0].cycles[0].remailedAt).toBe('2026-06-13')
  })

  it('is null-safe on missing notices/remails', () => {
    const h = buildCaseHistory(rawCase({ awol_notices: null }))
    expect(h.notices).toEqual([])
    const h2 = buildCaseHistory(rawCase({ awol_notices: [
      { sequence: 1, date_sent: null, registry_receipt_no: null, delivery_status: null, pdf_path: null, proof_path: null, address_snapshot: null, returned_at: null, returned_reason: null, returned_resolution: null, resolution_note: null, resolved_at: null, resolved_by: null, awol_notice_remails: null },
    ] }))
    expect(h2.notices[0].cycles).toEqual([])
  })
})

describe('bounced parity with returned-queue semantics', () => {
  it('is false when a later mailed notice supersedes an earlier returned one (the e2e fixture shape)', () => {
    const h = buildCaseHistory(rawCase({
      confirmed_at: 'x',
      awol_notices: [
        { sequence: 1, date_sent: '2026-06-05', registry_receipt_no: null, delivery_status: 'returned', pdf_path: null, proof_path: null, address_snapshot: null, returned_at: '2026-06-10', returned_reason: null, returned_resolution: null, resolution_note: null, resolved_at: null, resolved_by: null, awol_notice_remails: [] },
        { sequence: 2, date_sent: '2026-06-12', registry_receipt_no: null, delivery_status: 'mailed', pdf_path: null, proof_path: null, address_snapshot: null, returned_at: null, returned_reason: null, returned_resolution: null, resolution_note: null, resolved_at: null, resolved_by: null, awol_notice_remails: [] },
      ],
    }))
    expect(h.bounced).toBe(false)
  })

  it('is true when the latest sent notice is returned and unresolved on an open case', () => {
    const h = buildCaseHistory(rawCase({
      confirmed_at: 'x',
      awol_notices: [
        { sequence: 1, date_sent: '2026-06-05', registry_receipt_no: null, delivery_status: 'returned', pdf_path: null, proof_path: null, address_snapshot: null, returned_at: '2026-06-10', returned_reason: null, returned_resolution: null, resolution_note: null, resolved_at: null, resolved_by: null, awol_notice_remails: [] },
      ],
    }))
    expect(h.bounced).toBe(true)
  })

  it('is false on a closed case regardless of notice status', () => {
    const h = buildCaseHistory(rawCase({
      closed_at: 'x', outcome: 'permanent',
      awol_notices: [
        { sequence: 1, date_sent: '2026-06-05', registry_receipt_no: null, delivery_status: 'returned', pdf_path: null, proof_path: null, address_snapshot: null, returned_at: '2026-06-10', returned_reason: null, returned_resolution: null, resolution_note: null, resolved_at: null, resolved_by: null, awol_notice_remails: [] },
      ],
    }))
    expect(h.bounced).toBe(false)
  })
})

describe('buildAllCaseHistories', () => {
  it('maps each case and tolerates an empty list', () => {
    expect(buildAllCaseHistories([])).toEqual([])
    expect(buildAllCaseHistories([rawCase(), rawCase({ id: 'c2' })]).map((c) => c.id)).toEqual(['c1', 'c2'])
  })
})

describe('anyOpenCaseBounced on the trimmed header-select shape', () => {
  // The profile page's header-marker read fetches ONLY the columns caseBounced
  // needs (id, closed_at, and per-notice sequence/date_sent/delivery_status/
  // returned_resolution/returned_at). These rows arrive with every other RawCase
  // field undefined; assert the bounce result is still correct from that shape so
  // the trimmed select can never silently diverge from the tab's full-shape read.
  function trimmedOpenCase(
    notices: Array<{
      sequence: number
      date_sent: string | null
      delivery_status: string | null
      returned_resolution: string | null
      returned_at: string | null
    }>,
  ): RawCase {
    return { id: 'h1', closed_at: null, awol_notices: notices } as unknown as RawCase
  }

  it('is true when the latest sent notice is returned + unresolved', () => {
    expect(
      anyOpenCaseBounced([
        trimmedOpenCase([
          { sequence: 1, date_sent: '2026-06-05', delivery_status: 'returned', returned_resolution: null, returned_at: '2026-06-10' },
        ]),
      ]),
    ).toBe(true)
  })

  it('is false when a later mailed notice supersedes an earlier returned one', () => {
    expect(
      anyOpenCaseBounced([
        trimmedOpenCase([
          { sequence: 1, date_sent: '2026-06-05', delivery_status: 'returned', returned_resolution: null, returned_at: '2026-06-10' },
          { sequence: 2, date_sent: '2026-06-12', delivery_status: 'mailed', returned_resolution: null, returned_at: null },
        ]),
      ]),
    ).toBe(false)
  })

  it('tolerates a case with no notices', () => {
    expect(anyOpenCaseBounced([trimmedOpenCase([])])).toBe(false)
  })
})
