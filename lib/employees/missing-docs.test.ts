// lib/employees/missing-docs.test.ts
import { describe, it, expect } from 'vitest'
import { computeMissingByType, computeMissingByDetachment, type RequiredType, type EmployeeLite, type HeldKey } from './missing-docs'

const required: RequiredType[] = [
  { id: 't1', key: 'nbi_clearance', label: 'NBI Clearance', applies_to: 'all' },
  { id: 't2', key: 'sup_cert', label: 'Supervisor Cert', applies_to: 'supervisor' },
]
const employees: EmployeeLite[] = [
  { id: 'e1', isSupervisor: false, detachmentId: 'd1' },
  { id: 'e2', isSupervisor: true, detachmentId: 'd1' },
  { id: 'e3', isSupervisor: false, detachmentId: 'd2' },
  { id: 'e4', isSupervisor: false, detachmentId: null },
]
const held: HeldKey[] = [{ employeeId: 'e1', typeId: 't1' }]

describe('computeMissingByDetachment', () => {
  it('ranks detachments by total missing, with per-type breakdown', () => {
    const rows = computeMissingByDetachment(required, employees, held)
    // d1: e1 holds t1; e2 missing t1 + t2 → 2 missing. d2: e3 missing t1 → 1. null: e4 missing t1 → 1.
    expect(rows[0]).toEqual({
      detachmentId: 'd1', guards: 2, missing: 2,
      perType: { t1: 1, t2: 1 },
    })
    expect(rows).toHaveLength(3)
    expect(rows.map((r) => r.missing)).toEqual([2, 1, 1])
  })

  it('drops a detachment whose guards hold everything applicable', () => {
    // d1's only guard holds the one type that applies to them → 0 missing → dropped.
    const fullyCovered: EmployeeLite[] = [
      { id: 'e1', isSupervisor: false, detachmentId: 'd1' },
      { id: 'e2', isSupervisor: false, detachmentId: 'd2' },
    ]
    const heldAll: HeldKey[] = [{ employeeId: 'e1', typeId: 't1' }]
    const rows = computeMissingByDetachment(required, fullyCovered, heldAll)
    expect(rows.map((r) => r.detachmentId)).toEqual(['d2'])
  })

  it('breaks equal-missing ties by guard count desc', () => {
    // d1: 3 guards, 2 missing (e1 holds t1). d2: 2 guards, 2 missing. Equal missing → d1 first (more guards).
    const tied: EmployeeLite[] = [
      { id: 'e1', isSupervisor: false, detachmentId: 'd1' },
      { id: 'e2', isSupervisor: false, detachmentId: 'd1' },
      { id: 'e3', isSupervisor: false, detachmentId: 'd1' },
      { id: 'e4', isSupervisor: false, detachmentId: 'd2' },
      { id: 'e5', isSupervisor: false, detachmentId: 'd2' },
    ]
    const heldTied: HeldKey[] = [{ employeeId: 'e1', typeId: 't1' }]
    const rows = computeMissingByDetachment(required, tied, heldTied)
    expect(rows.map((r) => r.missing)).toEqual([2, 2])
    expect(rows.map((r) => r.detachmentId)).toEqual(['d1', 'd2'])
    expect(rows.map((r) => r.guards)).toEqual([3, 2])
  })

  it('existing computeMissingByType is untouched by the EmployeeLite extension', () => {
    const byType = computeMissingByType(required, employees, held)
    const nbi = byType.find((r) => r.typeId === 't1')
    expect(nbi?.applicable).toBe(4)
    expect(nbi?.missing).toBe(3)
  })
})
