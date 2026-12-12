// Trash tab registry — pure data (no React / Supabase imports) so both the
// server loader and the client component can import it. Tab keys are STABLE:
// deep links (?tab=) and the PR1 nav badge depend on them.

export type TrashTabKey =
  | 'uir'
  | 'ci'
  | 'soundoff'
  | 'guard_soundoff'
  | 'inspection'
  | 'inspection_ps_sp'
  | 'inspection_det'
  | 'inspection_ps_det'

/** A FK column whose related-record name is searchable (resolved → .in()). */
export type TrashNameRef = {
  fkCol: string
  relTable: 'employees' | 'detachments'
  nameCol: 'full_name' | 'name'
}

export type TrashTabConfig = {
  key: TrashTabKey
  /** Short label shown on the tab trigger. */
  label: string
  table: string
  /** PostgREST select string (mirrors the fields the client columns render). */
  select: string
  /** Base-table text columns matched with ilike. */
  textCols: string[]
  /** FK columns whose related name is searchable. */
  nameRefs: TrashNameRef[]
}

export const TRASH_TABS: TrashTabConfig[] = [
  {
    key: 'uir',
    label: 'UIRs',
    table: 'guard_uirs',
    select: 'id, uir_ref, incident_type, risk_category, incident_date, deleted_at, deleted_by, review_status',
    textCols: ['uir_ref'],
    nameRefs: [],
  },
  {
    key: 'ci',
    label: 'Critical Incidents',
    table: 'sa_critical_incidents',
    select: 'id, incident_ref, incident_type, risk_category, incident_date, deleted_at, deleted_by, status',
    textCols: ['incident_ref'],
    nameRefs: [],
  },
  {
    key: 'soundoff',
    label: 'Sound-offs',
    table: 'sa_soundoffs',
    select: 'id, sa_id, type, shift, status, submitted_at, photo_url, deleted_at, deleted_by, sa:employees!sa_id(full_name)',
    textCols: [],
    nameRefs: [{ fkCol: 'sa_id', relTable: 'employees', nameCol: 'full_name' }],
  },
  {
    // guard_soundoffs has NO `status` column (invariant #1 — it lives on dtr_entries).
    key: 'guard_soundoff',
    label: 'Guard Sound-offs',
    table: 'guard_soundoffs',
    select: 'id, guard_id, type, shift, submitted_at, photo_url, deleted_at, deleted_by, guard:employees!guard_id(full_name)',
    textCols: [],
    nameRefs: [{ fkCol: 'guard_id', relTable: 'employees', nameCol: 'full_name' }],
  },
  {
    // store_id FK points to detachments, not stores (invariant #4).
    key: 'inspection',
    label: 'McDo Inspections',
    table: 'sa_inspections_sp',
    select: 'id, inspection_ref, overall_score, submitted_at, guard_name, store_id, deleted_at, deleted_by, detachments(name)',
    textCols: ['inspection_ref', 'guard_name'],
    nameRefs: [],
  },
  {
    key: 'inspection_ps_sp',
    label: 'Planet Sports Insp.',
    table: 'sa_inspections_planet_sports_sp',
    select: 'id, inspection_ref, overall_score, submitted_at, guard_name, store_id, deleted_at, deleted_by, detachments(name)',
    textCols: ['inspection_ref', 'guard_name'],
    nameRefs: [],
  },
  {
    key: 'inspection_det',
    label: 'Inspections (Other Det.)',
    table: 'sa_inspections_det',
    select: 'id, submitted_at, total_violations, review_status, detachment_id, deleted_at, deleted_by, detachments(name), sa:employees!sa_id(full_name)',
    textCols: [],
    nameRefs: [
      { fkCol: 'detachment_id', relTable: 'detachments', nameCol: 'name' },
      { fkCol: 'sa_id', relTable: 'employees', nameCol: 'full_name' },
    ],
  },
  {
    key: 'inspection_ps_det',
    label: 'Planet Sports (Other Det.)',
    table: 'sa_inspections_planet_sports_det',
    select: 'id, submitted_at, total_violations, review_status, detachment_id, deleted_at, deleted_by, detachments(name), sa:employees!sa_id(full_name)',
    textCols: [],
    nameRefs: [
      { fkCol: 'detachment_id', relTable: 'detachments', nameCol: 'name' },
      { fkCol: 'sa_id', relTable: 'employees', nameCol: 'full_name' },
    ],
  },
]

export const TRASH_TAB_KEYS: TrashTabKey[] = TRASH_TABS.map((t) => t.key)

export function isTrashTabKey(v: string | null | undefined): v is TrashTabKey {
  return !!v && TRASH_TAB_KEYS.includes(v as TrashTabKey)
}

export function trashTabConfig(key: TrashTabKey): TrashTabConfig {
  const cfg = TRASH_TABS.find((t) => t.key === key)
  if (!cfg) throw new Error(`Unknown trash tab: ${key}`)
  return cfg
}
