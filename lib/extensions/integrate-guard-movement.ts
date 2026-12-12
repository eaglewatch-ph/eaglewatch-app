// lib/extensions/integrate-guard-movement.ts
//
// Given a set of DTR extension rows and the guard movements active on the
// same dates, return a map identifying which extension is explained by
// which movement. Used by audit views so admins see "this extension is
// covered by borrowed-duty AO #123" instead of investigating an apparent
// unauthorized stay.
//
// Three covering kinds are recognized:
//
// 1. 'on_duty_borrowed' — a dedicated guard_movement_reports row of
//    type 'on_duty_borrowed' (the guard is officially on borrowed duty
//    at a different post). Strongest signal.
//
// 2. 'recalled' — derived from the `recalled_guard_data` JSONB column
//    on absence-type movement rows (AWOL Verified / Sick Leave /
//    Emergency Leave). When a guard is absent, the form captures the
//    replacement guard who was recalled to cover. To use, build a
//    CoveringMovement per absence row with:
//      guard_id      = recalled_guard_data.guard_id
//      work_date     = parent movement's effective_date
//      movement_type = 'recalled'
//      id            = `${parent.id}:recalled`
//
// 3. 'extended_outgoing' — derived from the `extended_guard_data` JSONB
//    column on the same absence-type movements. Captures the outgoing
//    shift's guard who stayed late to cover the gap. Build with:
//      guard_id      = extended_guard_data.guard_id
//      work_date     = parent movement's effective_date
//      movement_type = 'extended_outgoing'
//      id            = `${parent.id}:extended`
//
// A guard on swap_day_off / consecutive_day_off is NOT working that day,
// so those movement types are intentionally NOT covering kinds.

export type ExtensionRow = {
  id: string
  guard_id: string
  work_date: string // YYYY-MM-DD
}

export type CoveringMovementKind = 'on_duty_borrowed' | 'recalled' | 'extended_outgoing'

export type CoveringMovement = {
  id: string
  guard_id: string
  work_date: string // YYYY-MM-DD
  movement_type: CoveringMovementKind
}

export type CoverageLink = {
  movement_id: string
  movement_type: CoveringMovementKind
}

// Higher number = stronger signal. When two movements cover the same
// (guard_id, work_date), the highest-precedence one wins.
// - on_duty_borrowed (3): a dedicated movement row — most explicit
// - recalled         (2): replacement guard, captured in JSONB
// - extended_outgoing(1): outgoing shift extended, captured in JSONB
const PRECEDENCE: Record<CoveringMovementKind, number> = {
  on_duty_borrowed:  3,
  recalled:          2,
  extended_outgoing: 1,
}

/**
 * Correlate extension rows with the guard movements that cover them.
 *
 * Returns a Map<extensionRowId, CoverageLink | null>:
 * - CoverageLink  when a covering movement exists for (guard_id, work_date)
 * - null          when no covering movement is found
 *
 * When multiple movements exist for the same (guard_id, work_date),
 * the one with the highest PRECEDENCE wins; ties keep the first seen.
 */
export function integrateGuardMovement(
  extensions: ExtensionRow[],
  movements: CoveringMovement[],
): Map<string /* extensionRowId */, CoverageLink | null> {
  // Build an index keyed by (guard_id, work_date) → highest-precedence movement
  const byKey = new Map<string, CoveringMovement>()
  for (const m of movements) {
    const key = `${m.guard_id}|${m.work_date}`
    const prev = byKey.get(key)
    if (!prev || PRECEDENCE[m.movement_type] > PRECEDENCE[prev.movement_type]) {
      byKey.set(key, m)
    }
  }

  const result = new Map<string, CoverageLink | null>()
  for (const e of extensions) {
    const m = byKey.get(`${e.guard_id}|${e.work_date}`)
    result.set(
      e.id,
      m ? { movement_id: m.id, movement_type: m.movement_type } : null,
    )
  }
  return result
}

/**
 * Shape of an absence-type guard_movement_reports row whose JSONB columns
 * may describe coverage. Only the fields we read are listed.
 */
export type AbsenceMovementRow = {
  id: string
  effective_date: string // YYYY-MM-DD
  recalled_guard_data?: { guard_id?: string | null } | null
  extended_guard_data?: { guard_id?: string | null } | null
}

/**
 * Extract zero, one, or two CoveringMovement entries from an absence row's
 * JSONB columns. AWOL / SL / EL rows can populate either, both, or neither.
 *
 * The work_date is taken from the parent row's effective_date. Callers
 * that need a different date semantics (e.g. extension that crosses
 * midnight onto effective_date - 1) should build CoveringMovement
 * entries directly instead of going through this helper.
 */
export function deriveCoveringFromAbsence(
  row: AbsenceMovementRow,
): CoveringMovement[] {
  const out: CoveringMovement[] = []
  const recalledId = row.recalled_guard_data?.guard_id
  if (recalledId) {
    out.push({
      id: `${row.id}:recalled`,
      guard_id: recalledId,
      work_date: row.effective_date,
      movement_type: 'recalled',
    })
  }
  const extendedId = row.extended_guard_data?.guard_id
  if (extendedId) {
    out.push({
      id: `${row.id}:extended`,
      guard_id: extendedId,
      work_date: row.effective_date,
      movement_type: 'extended_outgoing',
    })
  }
  return out
}
