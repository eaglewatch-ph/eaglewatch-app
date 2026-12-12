// Tier-crossing detection for the post-IDOF-write notification path.
// Pure: given snapshots of per-supervisor `standard` before and after a
// write, return the supervisors whose numeric tier-derived standard
// changed. Role changes (Pro-Rated ↔ numeric) and add/remove events
// are intentionally NOT flagged — those represent assignment changes,
// not tier crossings.

export interface SupervisorStandardSnapshot {
  /** Plan E2: the same person can be on a main and on its sub, so snapshots key by (detachment, person). Optional for legacy callers. */
  detachment_id?: string
  employee_id: string
  full_name: string
  standard: string | 'Pro-Rated' | null
}

export interface TierCrossing {
  detachment_id?: string
  employee_id: string
  full_name: string
  old_standard: string
  new_standard: string
}

function asNumericStandard(s: string | 'Pro-Rated' | null): number | null {
  if (s === null || s === 'Pro-Rated') return null
  const cleaned = s.replace(/[^\d.-]/g, '')
  if (!cleaned || cleaned === '-') return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

export function findTierCrossings(
  before: SupervisorStandardSnapshot[],
  after: SupervisorStandardSnapshot[],
): TierCrossing[] {
  const keyOf = (s: SupervisorStandardSnapshot): string => `${s.detachment_id ?? ''}:${s.employee_id}`
  const beforeByKey = new Map(before.map((s) => [keyOf(s), s]))
  const crossings: TierCrossing[] = []

  for (const a of after) {
    const b = beforeByKey.get(keyOf(a))
    if (!b) continue                              // new supervisor — not a crossing

    const beforeNum = asNumericStandard(b.standard)
    const afterNum  = asNumericStandard(a.standard)

    // Either side non-numeric → role change / removed standard → skip
    if (beforeNum === null || afterNum === null) continue

    if (beforeNum === afterNum) continue          // same value

    crossings.push({
      ...(a.detachment_id ? { detachment_id: a.detachment_id } : {}),
      employee_id: a.employee_id,
      full_name: a.full_name,
      old_standard: b.standard as string,
      new_standard: a.standard as string,
    })
  }

  return crossings
}
