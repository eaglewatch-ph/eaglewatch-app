// lib/deviations/sa-label.ts
//
// Who a detachment's row groups under in the Manpower Deviation table. One
// rule, shared by every loader that feeds ManhoursDeviationView (the SA /
// admin loader and the supervisors-portal computeDeviationBlocks), so the two
// pages can never disagree:
//
//   1. the `detachment_supervisors` row with position 'Security Assistant'
//      (the junction is the source of truth — invariant #11);
//   2. else the legacy free-text `detachments.sa_name_raw`;
//   3. else the 'Detachment Commander' — a site with no SA is still somebody's
//      (owner decision 2026-10-06: Inoza Tower has only a DC, and "SA ·
//      Unassigned" read as a data error);
//   4. else nobody.
//
// NOTE (store-group extra E6, D6): neither loader calls resolveSaLabel for steps 1-2 any more.
// The admin / SA loader (manhour-deviation-loader.ts) and the supervisors-portal
// computeDeviationBlocks both take the SA from the SQL key store_group_sa_key
// (lib/store-groups/sa-buckets.ts) and use this file only for the Detachment Commander
// fallback (step 3, dcHeadingFor) and the group-row label/ordering.
//
// Pure and client-safe — the queries live with each loader.

export const UNASSIGNED_SA_KEY = 'unassigned'

/** detachment_supervisors.position values the grouping reads. */
export const SA_POSITION = 'Security Assistant'
export const DC_POSITION = 'Detachment Commander'
export const GROUPING_POSITIONS = [SA_POSITION, DC_POSITION] as const

const DC_KEY_PREFIX = 'dc:'

export type SaLabel = { saKey: string; saName: string }

export function resolveSaLabel(
  people: { saEmployeeId?: string | null; dcEmployeeId?: string | null; saNameRaw?: string | null },
  nameById: ReadonlyMap<string, string>,
): SaLabel {
  if (people.saEmployeeId) {
    return { saKey: people.saEmployeeId, saName: nameById.get(people.saEmployeeId) ?? 'Unknown SA' }
  }
  const raw = people.saNameRaw?.trim()
  if (raw) return { saKey: `raw:${raw}`, saName: raw }
  if (people.dcEmployeeId) {
    return {
      // Own key space: the same person as SA of one site and DC of another
      // is two different groups.
      saKey: DC_KEY_PREFIX + people.dcEmployeeId,
      saName: nameById.get(people.dcEmployeeId) ?? 'Unknown Detachment Commander',
    }
  }
  return { saKey: UNASSIGNED_SA_KEY, saName: 'Unassigned' }
}

/**
 * The heading rule of the admin / SA loader (store-group extra E6, D6): the store's canonical
 * SQL-key bucket wins; only a store that key leaves UNASSIGNED and that has a Detachment
 * Commander reads under the DC (owner decision 2026-10-06). A display label below the one SA
 * rule, never part of it.
 */
export function dcHeadingFor(
  bucket: SaLabel,
  dcEmployeeId: string | null | undefined,
  nameById: ReadonlyMap<string, string>,
): SaLabel {
  if (bucket.saKey !== UNASSIGNED_SA_KEY || !dcEmployeeId) return bucket
  return resolveSaLabel({ dcEmployeeId }, nameById)
}

/** The group-row label: "SA · Jane Cruz", "Detachment Commander · …", or
 *  plain words when nobody is assigned. */
export function saGroupLabel(saKey: string, saName: string): string {
  if (saKey === UNASSIGNED_SA_KEY) return 'No SA or Detachment Commander'
  if (saKey.startsWith(DC_KEY_PREFIX)) return `Detachment Commander · ${saName}`
  return `SA · ${saName}`
}

/**
 * Row order for the deviation tables. The table draws one group per run of
 * equal saKey, so rows of a key must be contiguous — sorting by name alone is
 * not enough: the same person as SA of one site and Detachment Commander of
 * another (two keys, one name), or a legacy sa_name_raw that matches an
 * employee's name, would interleave by detachment name and split into
 * duplicate groups with partial subtotals. Order: name (the unassigned group
 * always last), then key, then detachment name.
 */
export function compareBySaGroup(
  a: { name: string; saKey?: string | null; saName?: string | null },
  b: { name: string; saKey?: string | null; saName?: string | null },
): number {
  const aKey = a.saKey ?? UNASSIGNED_SA_KEY
  const bKey = b.saKey ?? UNASSIGNED_SA_KEY
  if (aKey === UNASSIGNED_SA_KEY && bKey !== UNASSIGNED_SA_KEY) return 1
  if (bKey === UNASSIGNED_SA_KEY && aKey !== UNASSIGNED_SA_KEY) return -1
  const byName = (a.saName ?? 'Unassigned').localeCompare(b.saName ?? 'Unassigned')
  if (byName !== 0) return byName
  if (aKey !== bKey) return aKey < bKey ? -1 : 1
  return a.name.localeCompare(b.name)
}

/**
 * Index junction rows into per-detachment SA / DC picks. When a site has two
 * rows of the same position the lowest employee id wins — arbitrary but
 * stable, so the group never flips between renders.
 */
export function indexGroupingRows(
  rows: { detachment_id: string; employee_id: string; position: string | null }[],
): { saByDet: Map<string, string>; dcByDet: Map<string, string> } {
  const saByDet = new Map<string, string>()
  const dcByDet = new Map<string, string>()
  for (const r of rows) {
    const target = r.position === SA_POSITION ? saByDet : r.position === DC_POSITION ? dcByDet : null
    if (!target) continue
    const cur = target.get(r.detachment_id)
    if (!cur || r.employee_id < cur) target.set(r.detachment_id, r.employee_id)
  }
  return { saByDet, dcByDet }
}
