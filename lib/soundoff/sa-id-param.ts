// lib/soundoff/sa-id-param.ts
//
// `?sa_id=<employee uuid>` on the Sound-off tab pre-selects that SA in the
// dashboard's SA filter (the "SAs DO Overdue" card links here). Same param name
// the sibling inspection tabs use (lib/soundoff/inspection-list-filters.ts).
// The value reaches a query (the lookup of an SA who is not on duty), so it is
// validated as a bare uuid first; anything else is ignored, never an error.
// Accepted ids are lowercased: Postgres returns uuids lowercase, so a mixed-case
// param would otherwise miss the on-duty match and be appended a second time.

import { UUID_RE } from '@/lib/uuid'

/** The `sa_id` search param as a lowercase uuid, or undefined. A repeated param arrives
 *  as string[] and is invalid (same rule as the inspection tabs' bounds). */
export function parseSaIdParam(raw: unknown): string | undefined {
  return typeof raw === 'string' && UUID_RE.test(raw) ? raw.toLowerCase() : undefined
}
