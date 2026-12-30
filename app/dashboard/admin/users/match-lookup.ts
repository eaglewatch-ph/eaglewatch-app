import { selectInChunksStrict } from '@/lib/supabase/chunked-in'

/** One employee row the Unlinked table's possible-match lookup reads. */
export type MatchEmployeeRow = {
  id: string
  guard_code: string | null
  full_name: string | null
  status: string | null
  user_id?: string | null
  linked_user_ids?: string[] | null
  detachments?: { name: string | null } | { name: string | null }[] | null
  first_name?: string | null
  middle_name?: string | null
  last_name?: string | null
  suffix?: string | null
  employee_type?: string | null
  start_date?: string | null
}

// An `ilike` term costs ~20 characters more than a bare `.in()` value, so chunks are smaller than IN_CHUNK_SIZE to keep the URL short.
const CODE_CHUNK_SIZE = 25

// The claimed code is free text with no length limit, and the lookup now fails loud: one huge typed code would make its chunk's request fail on
// every page load and turn the whole column to "Matches unavailable". No real guard code is near this long, so a longer one is left out of the
// lookup (its cell reads "No employee with this code", which is true).
const MAX_CLAIMED_CODE_LENGTH = 64

// One quoted PostgREST `ilike` term for a typed code. LIKE wildcards in the code are escaped (`\` `%` `_`), then
// the value is double-quoted with `\` and `"` escaped, so a `,` `(` `)` in a typed code stays inside the term.
// (PostgREST also reads `*` as `%`: the exact-equality filter below removes anything that widens, and a code with a `*`
// is looked up alone, so its widened reply can only cut off its own match.)
function ilikeTerm(code: string): string {
  const pattern = code.replace(/[\\%_]/g, '\\$&')
  return `guard_code.ilike."${pattern.replace(/[\\"]/g, '\\$&')}"`
}

// Employees whose guard code is one of the codes the sign-ups typed, matched case-insensitively exactly like Manage → Link
// (findEmployeeByGuardCode in actions.ts), so a shown match is one the Link button can find. Chunked: the claimed-code
// list grows with unlinked signups, and a long filter in one URL trips the silent PostgREST truncation.
export async function findEmployeesByClaimedCodes(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  claimedCodes: string[],
): Promise<MatchEmployeeRow[]> {
  const wanted = new Set(claimedCodes.map((c) => c.toLowerCase()))
  const codes = [...wanted].filter((c) => c.length <= MAX_CLAIMED_CODE_LENGTH)
  // Same disambiguated detachment embed as the linked-employees query on the page.
  const run = (chunk: string[]) => supabase.from('employees').select('id, guard_code, full_name, first_name, middle_name, last_name, suffix, employee_type, start_date, status, user_id, linked_user_ids, detachments:detachment_id(name)').or(chunk.map(ilikeTerm).join(','))
  const rows = [
    ...(await selectInChunksStrict<MatchEmployeeRow>(codes.filter((c) => !c.includes('*')), run, CODE_CHUNK_SIZE)),
    ...(await selectInChunksStrict<MatchEmployeeRow>(codes.filter((c) => c.includes('*')), run, 1)),
  ]
  return rows.filter((r) => wanted.has((r.guard_code ?? '').toLowerCase()))
}
