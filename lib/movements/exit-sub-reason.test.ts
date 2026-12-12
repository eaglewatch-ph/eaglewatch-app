// Exit sub-reason taxonomy (Experience D5): label-map integrity + the
// parseMovementPayload capture block.
import { describe, expect, it } from 'vitest'
import {
  EXIT_SUB_REASONS, EXIT_SUB_REASON_LABEL, EXIT_SUB_REASON_GROUPS,
  EXIT_SUB_REASON_MOVEMENT_TYPES, EXIT_SUB_REASON_FILING_TYPES, exitSubReasonLabel,
} from './labels'
import { parseMovementPayload } from './payload'

describe('exit sub-reason taxonomy', () => {
  it('every canonical key has a label, and no orphan labels exist', () => {
    for (const k of EXIT_SUB_REASONS) expect(EXIT_SUB_REASON_LABEL[k]).toBeTruthy()
    expect(Object.keys(EXIT_SUB_REASON_LABEL).sort()).toEqual([...EXIT_SUB_REASONS].sort())
  })

  it('the select optgroups cover the taxonomy exactly once', () => {
    const grouped = EXIT_SUB_REASON_GROUPS.flatMap(g => g.keys)
    expect([...grouped].sort()).toEqual([...EXIT_SUB_REASONS].sort())
    expect(new Set(grouped).size).toBe(grouped.length)
  })

  it('filing types are a subset of sub-reason-capable types (awol_permanent is edit-only)', () => {
    for (const t of EXIT_SUB_REASON_FILING_TYPES) {
      expect(EXIT_SUB_REASON_MOVEMENT_TYPES.has(t)).toBe(true)
    }
    expect(EXIT_SUB_REASON_MOVEMENT_TYPES.has('awol_permanent')).toBe(true)
    expect(EXIT_SUB_REASON_FILING_TYPES.has('awol_permanent')).toBe(false)
    // awol_confirmed captures via its TYPED form (not the quick-file generic
    // branch) — in MOVEMENT_TYPES so payload/edit/display accept it, but not
    // a FILING_TYPE (that set gates the generic-branch select only).
    expect(EXIT_SUB_REASON_MOVEMENT_TYPES.has('awol_confirmed')).toBe(true)
    expect(EXIT_SUB_REASON_FILING_TYPES.has('awol_confirmed')).toBe(false)
    // deceased deliberately carries no sub-reason anywhere
    expect(EXIT_SUB_REASON_MOVEMENT_TYPES.has('deceased')).toBe(false)
  })

  it('label helper falls back to the raw value for unknown keys', () => {
    expect(exitSubReasonLabel('pay')).toBe('Pay / benefits')
    expect(exitSubReasonLabel('mystery')).toBe('mystery')
  })
})

describe('parseMovementPayload — exitSubReason', () => {
  const base = (movementType: string, extra?: Record<string, string>) => {
    const fd = new FormData()
    fd.set('guardId', '00000000-0000-0000-0000-000000000001')
    fd.set('detachmentId', '00000000-0000-0000-0000-000000000002')
    fd.set('movementType', movementType)
    fd.set('effectiveDate', '2026-08-12')
    for (const [k, v] of Object.entries(extra ?? {})) fd.set(k, v)
    return fd
  }

  it('accepts a canonical sub-reason on an exit type', () => {
    const r = parseMovementPayload(base('resigned', { exitSubReason: 'pay' }))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.payload.exit_sub_reason).toBe('pay')
  })

  it('omits the column entirely when not provided (null-safe insert)', () => {
    const r = parseMovementPayload(base('dismissed'))
    expect(r.ok).toBe(true)
    if (r.ok) expect('exit_sub_reason' in r.payload).toBe(false)
  })

  it('rejects a non-taxonomy value before it can hit the DB CHECK', () => {
    const r = parseMovementPayload(base('backout', { exitSubReason: 'salary' }))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/sub-reason/i)
  })

  it('accepts a sub-reason on awol_confirmed (typed-form capture at confirmation)', () => {
    const r = parseMovementPayload(base('awol_confirmed', { exitSubReason: 'another_job' }))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.payload.exit_sub_reason).toBe('another_job')
  })

  it('silently ignores a stale sub-reason on a non-exit type', () => {
    // new_guard: sub-reason-free type with no other required fields
    // (leave types would fail on their own REQUIRES_END rule, not this block).
    const r = parseMovementPayload(base('new_guard', { exitSubReason: 'pay' }))
    expect(r.ok).toBe(true)
    if (r.ok) expect('exit_sub_reason' in r.payload).toBe(false)
  })
})
