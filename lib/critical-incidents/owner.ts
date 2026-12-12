// lib/critical-incidents/owner.ts
// Pure helpers for case ownership. Client-safe (no server imports); shared by the
// Incidents list, the incident page and (PR2) the stats board.

export type OwnerRef = { assignedTo: string | null; ownerName: string | null }

/** What to print in an Owner cell. A name the viewer cannot read (RLS) renders as "Owner". */
export function ownerLabel(o: OwnerRef, viewerId: string | null): string {
  if (!o.assignedTo) return 'Unowned'
  if (viewerId && o.assignedTo === viewerId) return 'You'
  return o.ownerName?.trim() || 'Owner'
}

export type AssignMode = 'pick' | 'take' | 'none'

/** Admins open the picker (assign anyone or clear). An SA may only TAKE a case
 *  they FILED that is not already theirs: the UPDATE policy ("own or admin
 *  update", 20260904100000) admits a non-admin only as the filer or the current
 *  assignee, so a take by any other SA matches 0 rows and could only fail.
 *  `submittedBy: null` (a surface that cannot tell who filed) → no control for
 *  an SA — fail closed. Anyone else (e.g. a supervisor viewing a case shared
 *  with them, D15b) gets no control at all, mirroring the server gate in
 *  assign-actions.ts (it requires isAdmin || isSa, never "not admin"). */
export function assignMode(a: { isAdmin: boolean; isSa: boolean; viewerId: string; assignedTo: string | null; submittedBy: string | null }): AssignMode {
  if (a.isAdmin) return 'pick'
  if (!a.isSa) return 'none'
  if (a.assignedTo === a.viewerId) return 'none'
  return a.submittedBy === a.viewerId ? 'take' : 'none'
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

/** [incident − 7 days, incident], both instants as ISO strings (spec §8). */
export function uirsBeforeWindow(incidentIso: string): { from: string; to: string } {
  const t = Date.parse(incidentIso)
  return { from: new Date(t - SEVEN_DAYS_MS).toISOString(), to: new Date(t).toISOString() }
}
