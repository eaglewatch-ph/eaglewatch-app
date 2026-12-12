import { describe, expect, it } from 'vitest'
import { NEXT_STATUS, buildStatusPatch, planBulkTransition } from './findings-status'

describe('NEXT_STATUS', () => {
  it('permits reviewed → open (un-review) and resolved → open (reopen)', () => {
    expect(NEXT_STATUS.reviewed).toContain('open')
    expect(NEXT_STATUS.resolved).toContain('open')
  })
  it('does NOT permit resolved → reviewed — undo uses the restore path instead', () => {
    expect(NEXT_STATUS.resolved).not.toContain('reviewed')
  })
})

describe('buildStatusPatch', () => {
  const now = '2026-07-10T04:00:00.000Z'
  it('stamps reviewer on reviewed', () => {
    expect(buildStatusPatch('reviewed', 'u1', now)).toEqual({
      status: 'reviewed', reviewed_by: 'u1', reviewed_at: now,
    })
  })
  it('stamps resolver + trimmed note on resolved', () => {
    expect(buildStatusPatch('resolved', 'u1', now, '  fixed  ')).toEqual({
      status: 'resolved', resolved_by: 'u1', resolved_at: now, resolution_note: 'fixed',
    })
  })
  it('stores null for an absent/blank note', () => {
    expect(buildStatusPatch('resolved', 'u1', now).resolution_note).toBeNull()
    expect(buildStatusPatch('resolved', 'u1', now, '   ').resolution_note).toBeNull()
  })
  it('clears resolution fields on open', () => {
    expect(buildStatusPatch('open', 'u1', now)).toEqual({
      status: 'open', resolved_by: null, resolved_at: null, resolution_note: null,
    })
  })
})

describe('planBulkTransition', () => {
  it('applies legal moves and records each prior status', () => {
    const plan = planBulkTransition(
      [{ id: 'a', status: 'open' }, { id: 'b', status: 'reviewed' }], 'resolved')
    expect(plan.eligible).toEqual([{ id: 'a', prev: 'open' }, { id: 'b', prev: 'reviewed' }])
    expect(plan.skipped).toEqual([])
  })
  it('skips same-status rows with a reason', () => {
    const plan = planBulkTransition([{ id: 'a', status: 'resolved' }], 'resolved')
    expect(plan.eligible).toEqual([])
    expect(plan.skipped).toEqual([{ id: 'a', reason: 'already resolved' }])
  })
  it('skips illegal transitions with a reason', () => {
    const plan = planBulkTransition([{ id: 'a', status: 'resolved' }], 'reviewed')
    expect(plan.skipped).toEqual([{ id: 'a', reason: 'cannot move resolved to reviewed' }])
  })
  it('handles a mixed selection', () => {
    const plan = planBulkTransition([
      { id: 'a', status: 'open' }, { id: 'b', status: 'reviewed' }, { id: 'c', status: 'resolved' },
    ], 'open')
    expect(plan.eligible).toEqual([{ id: 'b', prev: 'reviewed' }, { id: 'c', prev: 'resolved' }])
    expect(plan.skipped).toEqual([{ id: 'a', reason: 'already open' }])
  })
})
