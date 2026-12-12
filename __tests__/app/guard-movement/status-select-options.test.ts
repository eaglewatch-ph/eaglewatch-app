// __tests__/app/guard-movement/status-select-options.test.ts
//
// The detail-page Review select derives its options from the canonical
// type-aware map (Batch C) — these tests pin the per-type carve-outs the
// old hand-rolled <select> got wrong (it offered Acknowledged to RBTDs and
// Pending/Acknowledged/Flagged to deployed rows).

import { describe, it, expect } from 'vitest'
import {
  adminStatusSelectOptions,
  statusChangeReasonPolicy,
} from '@/app/dashboard/admin/deployment/guard-movement/[id]/status-select-options'
import { RBTD_DISCIPLINE_NOTE_WARNING } from '@/lib/movements/transition-warnings'

const values = (opts: { value: string }[]) => opts.map((o) => o.value)

describe('adminStatusSelectOptions', () => {
  it('puts the current status first and never duplicates it', () => {
    const opts = adminStatusSelectOptions('on_sick_leave', 'pending')
    expect(opts[0].value).toBe('pending')
    expect(new Set(values(opts)).size).toBe(opts.length)
  })

  it('pending leave offers acknowledge / flag / cancel / withdraw — never borrowed or approve', () => {
    const v = values(adminStatusSelectOptions('on_sick_leave', 'pending'))
    expect(v).toEqual(expect.arrayContaining(['acknowledged', 'flagged', 'cancelled', 'withdrawn']))
    expect(v).not.toContain('borrowed')
    expect(v).not.toContain('approved_back_to_duty')
  })

  it('pending RBTD offers approve, never acknowledged', () => {
    const v = values(adminStatusSelectOptions('request_back_to_duty', 'pending'))
    expect(v).toContain('approved_back_to_duty')
    expect(v).not.toContain('acknowledged')
  })

  it('pending loan offers borrowed (confirm), never acknowledged', () => {
    const v = values(adminStatusSelectOptions('on_duty_borrowed', 'pending'))
    expect(v).toContain('borrowed')
    expect(v).not.toContain('acknowledged')
  })

  it('deployed AO offers ONLY cancel (the old select wrongly offered pending/acknowledged/flagged)', () => {
    const v = values(adminStatusSelectOptions('assignment_order', 'deployed'))
    expect(v).toEqual(['deployed', 'cancelled'])
  })

  it('terminal rows render only their own status (read-only select)', () => {
    expect(values(adminStatusSelectOptions('on_sick_leave', 'withdrawn'))).toEqual(['withdrawn'])
    expect(values(adminStatusSelectOptions('on_sick_leave', 'cancelled'))).toEqual(['cancelled'])
  })

  it('never offers automatic-only edges (approved → back_to_duty is the AO advance)', () => {
    const v = values(adminStatusSelectOptions('request_back_to_duty', 'approved_back_to_duty'))
    expect(v).not.toContain('back_to_duty')
  })

  it('labels are human nouns', () => {
    const opts = adminStatusSelectOptions('request_back_to_duty', 'pending')
    const approve = opts.find((o) => o.value === 'approved_back_to_duty')
    expect(approve?.label).toContain('Approved — Back to Duty')
  })
})

describe('statusChangeReasonPolicy', () => {
  it('flagged requires a reason', () => {
    expect(statusChangeReasonPolicy('on_sick_leave', false, 'pending', 'flagged').mode).toBe('required')
  })
  it('withdrawn requires a reason', () => {
    expect(statusChangeReasonPolicy('on_sick_leave', false, 'pending', 'withdrawn').mode).toBe('required')
  })
  it('discipline-case RBTD approve requires a note with the shared warning copy', () => {
    const p = statusChangeReasonPolicy('request_back_to_duty', true, 'pending', 'approved_back_to_duty')
    expect(p.mode).toBe('required')
    expect(p.warning).toBe(RBTD_DISCIPLINE_NOTE_WARNING)
  })
  it('non-discipline RBTD approve needs no reason', () => {
    expect(statusChangeReasonPolicy('request_back_to_duty', false, 'pending', 'approved_back_to_duty').mode).toBe('none')
  })
  it('cancel takes an optional reason and carries the revert warning from acknowledged', () => {
    const p = statusChangeReasonPolicy('on_sick_leave', false, 'acknowledged', 'cancelled')
    expect(p.mode).toBe('optional')
    expect(p.warning).toBeTruthy()
  })
  it('acknowledged → pending is optional-reason with the undo warning', () => {
    const p = statusChangeReasonPolicy('on_sick_leave', false, 'acknowledged', 'pending')
    expect(p.mode).toBe('optional')
    expect(p.warning).toBeTruthy()
  })
  it('flagged → pending (re-queue) needs nothing — only the acknowledged undo confirms', () => {
    expect(statusChangeReasonPolicy('on_sick_leave', false, 'flagged', 'pending')).toEqual({ mode: 'none', warning: undefined })
  })
  it('approved_back_to_duty → pending (undo RBTD approval) confirms with an optional audit note', () => {
    const p = statusChangeReasonPolicy('request_back_to_duty', false, 'approved_back_to_duty', 'pending')
    expect(p.mode).toBe('optional')
    expect(p.warning).toBeTruthy()
  })
  it('plain acknowledge needs nothing', () => {
    expect(statusChangeReasonPolicy('on_sick_leave', false, 'pending', 'acknowledged')).toEqual({ mode: 'none', warning: undefined })
  })
})
