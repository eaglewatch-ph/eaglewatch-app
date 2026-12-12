// Pure SA-name resolver for McDo stores. SA is derived from the store's linked
// detachment: primary source is the supervisor rows (detachment_supervisors →
// employees.full_name + id, uniformly position 'Security Assistant' for
// McDo); fallback is the denormalized detachments.sa_name_raw label. Blank
// for neither.
//
// supRows: one entry per detachment_supervisors row (already joined to the
//   employee name + id); multiple rows per detachment (e.g. day + night SA)
//   are deduped by name and sorted.
// rawByDet: detachment_id -> detachments.sa_name_raw (fallback only).
export function buildSaNameMap(
  supRows: { detachment_id: string; full_name: string | null }[],
  rawByDet: Map<string, string | null>,
): Map<string, string | null> {
  const out = new Map<string, string | null>()
  for (const [id, refs] of buildSaRefsMap(supRows.map((s) => ({ ...s, employee_id: null })), rawByDet)) {
    out.set(id, refs.length > 0 ? refs.map((r) => r.name).join(', ') : null)
  }
  return out
}

/** A resolved SA name plus (when known) the employee_id it links to. The
 *  `sa_name_raw` fallback carries no supervisor row, so it can never be
 *  attributed to an employee — `employeeId: null` there is expected, not a
 *  bug (there is nothing to link a profile to). */
export interface SaRef { name: string; employeeId: string | null }

/** Array form of buildSaNameMap — same sources and precedence, but the
 *  individual names stay separate, each paired with its employee_id when the
 *  source was a supervisor row. Names are "Last, First M." format, so a
 *  joined string can NEVER be split back apart; consumers that need
 *  per-person filtering or profile links (e.g. the Dashboard SA filter /
 *  profile link) must use this form. */
export function buildSaRefsMap(
  supRows: { detachment_id: string; employee_id: string | null; full_name: string | null }[],
  rawByDet: Map<string, string | null>,
): Map<string, SaRef[]> {
  const refsByDet = new Map<string, Map<string, string | null>>() // name -> first employee_id seen
  for (const r of supRows) {
    const n = r.full_name?.trim()
    if (!n) continue
    if (!refsByDet.has(r.detachment_id)) refsByDet.set(r.detachment_id, new Map())
    const byName = refsByDet.get(r.detachment_id)!
    if (!byName.has(n)) byName.set(n, r.employee_id ?? null)
  }

  const out = new Map<string, SaRef[]>()
  const allIds = new Set<string>([...refsByDet.keys(), ...rawByDet.keys()])
  for (const id of allIds) {
    const byName = refsByDet.get(id)
    if (byName && byName.size > 0) {
      out.set(
        id,
        Array.from(byName.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([name, employeeId]) => ({ name, employeeId })),
      )
    } else {
      const raw = rawByDet.get(id)?.trim()
      // Fallback source has no supervisor row to attach an employee_id to —
      // this is the expected shape, not a missed lookup.
      out.set(id, raw && raw.length > 0 ? [{ name: raw, employeeId: null }] : [])
    }
  }
  return out
}
