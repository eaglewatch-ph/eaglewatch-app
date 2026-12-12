import { describe, it, expect } from 'vitest'
import { partitionReassign, buildReassignPatch, REASSIGN_CAP } from '@/lib/reports/reassign'

describe('partitionReassign', () => {
  it('keeps only rows whose target columns actually change', () => {
    const rows = [
      { id: 'a', detachment_id: 'd1', sa_id: 's1' },
      { id: 'b', detachment_id: 'd2', sa_id: 's1' }, // detachment already target -> skip when only detachment changes
      { id: 'c', detachment_id: 'd1', sa_id: 's2' },
    ]
    const r = partitionReassign(rows, { detachmentId: 'd2' })
    expect(r.changedIds.sort()).toEqual(['a', 'c'])
    expect(r.skipped).toBe(1)
  })

  it('treats an SA-only reassign and detects no-ops on sa_id', () => {
    const rows = [
      { id: 'a', detachment_id: 'd1', sa_id: 's1' },
      { id: 'b', detachment_id: 'd1', sa_id: 's2' },
    ]
    const r = partitionReassign(rows, { saId: 's2' })
    expect(r.changedIds).toEqual(['a'])
    expect(r.skipped).toBe(1)
  })

  it('a combined detachment+sa change counts as changed if either differs', () => {
    const rows = [{ id: 'a', detachment_id: 'd2', sa_id: 's2' }]
    expect(partitionReassign(rows, { detachmentId: 'd2', saId: 's2' }).changedIds).toEqual([])
    expect(partitionReassign(rows, { detachmentId: 'd2', saId: 's3' }).changedIds).toEqual(['a'])
  })

  it('REASSIGN_CAP mirrors the bulk ceiling', () => {
    expect(REASSIGN_CAP).toBe(200)
  })

  it('treats an empty target as "nothing changed" (all skipped)', () => {
    const rows = [{ id: 'a', detachment_id: 'd1', sa_id: 's1' }]
    const r = partitionReassign(rows, {})
    expect(r.changedIds).toEqual([])
    expect(r.skipped).toBe(1)
  })
})

describe('buildReassignPatch', () => {
  it('saId supplied + target employee has a user_id -> patch includes assigned_to, assigned_by, assigned_at', () => {
    const patch = buildReassignPatch({
      saId: 's2',
      assignedTo: 'profile-u2',
      assignedBy: 'profile-admin1',
      assignedAt: '2026-09-04T10:00:00.000Z',
    })
    expect(patch).toEqual({
      sa_id: 's2',
      assigned_to: 'profile-u2',
      assigned_by: 'profile-admin1',
      assigned_at: '2026-09-04T10:00:00.000Z',
    })
  })

  it('saId supplied + target employee has user_id = null -> patch does NOT include assigned_to, assigned_by, or assigned_at, even if the caller passed them', () => {
    const patch = buildReassignPatch({
      saId: 's2',
      assignedTo: null,
      assignedBy: 'profile-admin1',
      assignedAt: '2026-09-04T10:00:00.000Z',
    })
    expect(patch).toEqual({ sa_id: 's2' })
    expect(patch).not.toHaveProperty('assigned_to')
    expect(patch).not.toHaveProperty('assigned_by')
    expect(patch).not.toHaveProperty('assigned_at')
  })

  it('detachment-only reassignment -> patch does not include assigned_to, assigned_by, assigned_at, or sa_id at all', () => {
    const patch = buildReassignPatch({
      detachmentId: 'd3',
      assignedBy: 'profile-admin1',
      assignedAt: '2026-09-04T10:00:00.000Z',
    })
    expect(patch).toEqual({ detachment_id: 'd3' })
    expect(patch).not.toHaveProperty('assigned_to')
    expect(patch).not.toHaveProperty('assigned_by')
    expect(patch).not.toHaveProperty('assigned_at')
    expect(patch).not.toHaveProperty('sa_id')
  })

  it('saId supplied but assignedTo not resolved (undefined) -> patch does not include assigned_to, assigned_by, or assigned_at', () => {
    const patch = buildReassignPatch({ saId: 's2', assignedBy: 'profile-admin1', assignedAt: '2026-09-04T10:00:00.000Z' })
    expect(patch).toEqual({ sa_id: 's2' })
  })

  it('assigned_to transferred without assignedBy/assignedAt supplied leaves the audit columns untouched (caller opted out)', () => {
    const patch = buildReassignPatch({ saId: 's2', assignedTo: 'profile-u2' })
    expect(patch).toEqual({ sa_id: 's2', assigned_to: 'profile-u2' })
  })

  it('a combined detachment+sa reassign carries assigned_to/assigned_by/assigned_at alongside detachment_id', () => {
    const patch = buildReassignPatch({
      detachmentId: 'd3',
      saId: 's2',
      assignedTo: 'profile-u2',
      assignedBy: 'profile-admin1',
      assignedAt: '2026-09-04T10:00:00.000Z',
    })
    expect(patch).toEqual({
      detachment_id: 'd3',
      sa_id: 's2',
      assigned_to: 'profile-u2',
      assigned_by: 'profile-admin1',
      assigned_at: '2026-09-04T10:00:00.000Z',
    })
  })
})
