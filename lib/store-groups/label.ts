/** Store-group display strings. Client-safe (no server imports). */
export const UNGROUPED_LABEL = 'Ungrouped'
export const GROUP_NAME_MAX = 40

const clean = (name: string | null | undefined): string => (name ?? '').trim()

/** Header label: "Group 22 · Iloilo" / "Group 22". */
export function formatGroupLabel(storeGroup: number, name?: string | null): string {
  const n = clean(name)
  return n ? `Group ${storeGroup} · ${n}` : `Group ${storeGroup}`
}

/** Picker pill: "22 · Iloilo" / "22". */
export function formatGroupPill(storeGroup: number, name?: string | null): string {
  const n = clean(name)
  return n ? `${storeGroup} · ${n}` : String(storeGroup)
}

/** DMC "Group No." value: "22 (Iloilo)" / "22" / "" when ungrouped. */
export function formatDmcGroupNo(storeGroup: number | null, name?: string | null): string {
  if (storeGroup == null) return ''
  const n = clean(name)
  return n ? `${storeGroup} (${n})` : String(storeGroup)
}

/** Audit before/after value (extra E3): the header label, or "Ungrouped". */
export function auditGroupLabel(storeGroup: number | null, name?: string | null): string {
  return storeGroup == null ? UNGROUPED_LABEL : formatGroupLabel(storeGroup, name)
}
