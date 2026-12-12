// lib/employees/missing-docs.ts
export type RequiredType = { id: string; key: string; label: string; applies_to: 'all' | 'supervisor' | 'armed' }
export type EmployeeLite = { id: string; isSupervisor: boolean; detachmentId: string | null }
export type HeldKey = { employeeId: string; typeId: string }
export type MissingByType = { typeId: string; label: string; applicable: number; missing: number }
export type MissingByDetachment = {
  detachmentId: string | null
  /** Active guards in this detachment (the tab's active-employee scope). */
  guards: number
  /** Total missing required docs across those guards. */
  missing: number
  /** typeId → missing count. */
  perType: Record<string, number>
}

/** True when a required type applies to an employee (v1: 'all' or 'supervisor'; 'armed' not yet resolvable → applies to none). */
export function appliesToEmployee(type: RequiredType, emp: EmployeeLite): boolean {
  if (type.applies_to === 'all') return true
  if (type.applies_to === 'supervisor') return emp.isSupervisor
  return false // 'armed' — no armed-post signal in v1
}

export function computeMissingByType(required: RequiredType[], employees: EmployeeLite[], held: HeldKey[]): MissingByType[] {
  const heldSet = new Set(held.map((h) => `${h.employeeId}:${h.typeId}`))
  return required.map((t) => {
    const pop = employees.filter((e) => appliesToEmployee(t, e))
    const missing = pop.filter((e) => !heldSet.has(`${e.id}:${t.id}`)).length
    return { typeId: t.id, label: t.label, applicable: pop.length, missing }
  })
}

/**
 * League table: for each detachment among the given (already-scoped, active)
 * employees, count total "No Record" gaps across required doc types that
 * apply to each guard — using the exact same `appliesToEmployee` rule as
 * `computeMissingByType` (so the two tables never disagree on what "applies"
 * means). Sorted by total missing desc (ties broken by guard count desc).
 * Detachments with zero missing are dropped — this is a "who needs
 * attention" ranking, not a full roster.
 */
export function computeMissingByDetachment(
  required: RequiredType[],
  employees: EmployeeLite[],
  held: HeldKey[],
): MissingByDetachment[] {
  const heldSet = new Set(held.map((h) => `${h.employeeId}:${h.typeId}`))
  const byDet = new Map<string | null, MissingByDetachment>()
  for (const emp of employees) {
    let row = byDet.get(emp.detachmentId)
    if (!row) {
      row = { detachmentId: emp.detachmentId, guards: 0, missing: 0, perType: {} }
      byDet.set(emp.detachmentId, row)
    }
    row.guards += 1
    for (const t of required) {
      if (!appliesToEmployee(t, emp)) continue
      if (heldSet.has(`${emp.id}:${t.id}`)) continue
      row.missing += 1
      row.perType[t.id] = (row.perType[t.id] ?? 0) + 1
    }
  }
  return [...byDet.values()]
    .filter((r) => r.missing > 0)
    .sort((a, b) => b.missing - a.missing || b.guards - a.guards)
}
