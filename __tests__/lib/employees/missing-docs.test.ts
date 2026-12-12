// __tests__/lib/employees/missing-docs.test.ts
import { describe, it, expect } from 'vitest'
import { computeMissingByType, type RequiredType, type EmployeeLite, type HeldKey } from '@/lib/employees/missing-docs'

const required: RequiredType[] = [
  { id: 't1', key: 'security_license', label: 'Security License', applies_to: 'all' },
  { id: 't2', key: 'firearms', label: 'Firearms', applies_to: 'supervisor' },
]
const employees: EmployeeLite[] = [
  { id: 'e1', isSupervisor: false, detachmentId: 'd1' },
  { id: 'e2', isSupervisor: true, detachmentId: 'd1' },
]

describe('computeMissingByType', () => {
  it('counts employees in the applicable population who lack each required type', () => {
    const held: HeldKey[] = [{ employeeId: 'e1', typeId: 't1' }] // e1 has the license
    const out = computeMissingByType(required, employees, held)
    // t1 applies to all (2 employees), e1 has it → 1 missing (e2)
    expect(out.find((m) => m.typeId === 't1')).toMatchObject({ applicable: 2, missing: 1 })
    // t2 applies to supervisors only (e2), nobody has it → 1 missing
    expect(out.find((m) => m.typeId === 't2')).toMatchObject({ applicable: 1, missing: 1 })
  })

  it('reports 100% coverage as 0 missing', () => {
    const held: HeldKey[] = [{ employeeId: 'e1', typeId: 't1' }, { employeeId: 'e2', typeId: 't1' }, { employeeId: 'e2', typeId: 't2' }]
    const out = computeMissingByType(required, employees, held)
    expect(out.find((m) => m.typeId === 't1')?.missing).toBe(0)
    expect(out.find((m) => m.typeId === 't2')?.missing).toBe(0)
  })
})
