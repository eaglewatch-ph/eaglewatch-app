// lib/idof/informed-by.ts
// Who sent an IDOF line to Accounting (idof_entries.accounting_informed_by -> profiles.id, stamped by the
// idof_entries_stamp_informed_by trigger). Pure: safe for client components, loaders and tests.

/** PostgREST embed for the actor's profile. The `!accounting_informed_by` hint names the FK column, so the embed
 *  stays unambiguous if idof_entries ever gains a second profiles FK. Append it to an idof_entries select list. */
export const IDOF_INFORMED_BY_EMBED = 'informed_by_profile:profiles!accounting_informed_by(full_name)'

type EmbeddedProfile = { full_name?: string | null } | { full_name?: string | null }[] | null | undefined

/** The actor's display name from a row loaded with IDOF_INFORMED_BY_EMBED; null when unknown (blank date, a
 *  system/service stamp, a row from before the column existed, or a profile the viewer cannot read). */
export function informedByName(row: { informed_by_profile?: EmbeddedProfile }): string | null {
  const p = row.informed_by_profile
  const one = Array.isArray(p) ? p[0] : p
  const name = one?.full_name?.trim()
  return name ? name : null
}
