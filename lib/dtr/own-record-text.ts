// Client-safe half of own-record.ts (that file reaches the service-role client, so a client component must not import it).

export const OWN_DTR_RECORD_REFUSED = "You can't add, change or confirm hours on your own time record. Ask a colleague or an admin to do it."
/** The muted line a cell shows in place of the buttons the server would refuse (#3259). */
export const OWN_DTR_RECORD_NOTICE = "This is your own time record, so you can't add, change or confirm its hours. Ask a colleague or an admin."
/** The line a DAR / sound-off conflict panel shows in place of Keep DAR / Use sound-off on the viewer's own record (the resolver refuses it, OWN_DMC_RESOLVE_REFUSED). */
export const OWN_DAR_CONFLICT_NOTICE = "This is your own time record, so you can't pick which hours are paid. Ask a colleague or an admin."

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The canonical (hyphenated, lowercase) spelling of a uuid, or null for anything else. Postgres reads an uppercase, braced or unhyphenated uuid as the same employee,
 * while the own-id set holds the canonical text: a string compare on the raw client value would miss an own id spelled differently.
 */
export function canonicalUuid(v: unknown): string | null {
  return typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : null
}

/** Whether a non-admin viewer owns this guard's record (the screen-side mirror of the server refusal). An admin never does. */
export function isOwnDtrCell(viewer: { isAdmin: boolean; ownEmployeeIds?: readonly string[] } | undefined, guardId: unknown): boolean {
  if (!viewer || viewer.isAdmin || !viewer.ownEmployeeIds?.length) return false
  const g = canonicalUuid(guardId)
  return g !== null && viewer.ownEmployeeIds.includes(g)
}
