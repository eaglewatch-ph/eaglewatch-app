// lib/doc201/detachment-commanders.ts
//
// The name shown in the LESP License list's "Detachment Commander" column (screen, PDF and Excel). Display only: the notify-now recipients
// are unchanged. Read straight from detachment_supervisors (position exactly 'Detachment Commander') for the detachments on the page, so the
// licence RPC needs no migration. One name per detachment, like lib/allowance/roster-clusters.ts (first commander wins): the earliest
// assignment, never a permanently-out person (they are not on the roster any more), never an assistant or a plain supervisor.

import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export const DETACHMENT_COMMANDER_POSITION = 'Detachment Commander'
/** Shown where a detachment has no commander (or the guard has no detachment). */
export const NO_COMMANDER_LABEL = 'No commander set'

export type CommanderCandidate = {
  detachment_id: string
  position: string | null
  full_name: string
  status: string
  created_at: string
}

/** detachment id -> its commander's name; a detachment with none is absent. */
export function pickDetachmentCommanders(rows: readonly CommanderCandidate[]): Map<string, string> {
  const best = new Map<string, CommanderCandidate>()
  for (const r of rows) {
    if (r.position !== DETACHMENT_COMMANDER_POSITION || isPermanentOutStatus(r.status)) continue
    const cur = best.get(r.detachment_id)
    if (!cur || r.created_at < cur.created_at || (r.created_at === cur.created_at && r.full_name.localeCompare(cur.full_name, 'en') < 0)) {
      best.set(r.detachment_id, r)
    }
  }
  return new Map([...best].map(([id, r]) => [id, r.full_name]))
}

type SupRow = { detachment_id: string; position: string | null; created_at: string; employees: { full_name: string | null; status: string | null } | null }

/** The commanders of `detachmentIds` (chunked `.in`, h12). A failed read throws: "No commander set" must never be a read failure in disguise. */
export async function loadDetachmentCommanders(admin: any, detachmentIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(detachmentIds)]
  const rows = await selectAllInChunks<SupRow>(ids, (chunk) =>
    admin.from('detachment_supervisors')
      .select('detachment_id, position, created_at, employees(full_name, status)')
      .eq('position', DETACHMENT_COMMANDER_POSITION)
      .in('detachment_id', chunk))
  return pickDetachmentCommanders(rows.flatMap((r) => (r.employees?.full_name
    ? [{ detachment_id: r.detachment_id, position: r.position, full_name: r.employees.full_name, status: r.employees.status ?? '', created_at: r.created_at }]
    : [])))
}

/** `rows` with `commanderName` filled from detachment_supervisors (null = no commander set, or the guard has no detachment). */
export async function withDetachmentCommanders<T extends { detachmentId: string | null; commanderName: string | null }>(admin: any, rows: T[]): Promise<T[]> {
  const commanders = await loadDetachmentCommanders(admin, rows.flatMap((r) => (r.detachmentId ? [r.detachmentId] : [])))
  return rows.map((r) => ({ ...r, commanderName: r.detachmentId ? commanders.get(r.detachmentId) ?? null : null }))
}
