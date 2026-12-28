import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import type { ReclassifyDirectionFilter } from './reclassify-pure'

const COLUMNS = 'id, employee_id, guard_code, from_type, to_type, direction, reason, changed_at, changed_by, employees!employee_id(full_name), detachments!detachment_id(name)'
// Second, aliased embeds that exist only to be searched: filtering the display embeds above would blank the name or
// store of a row that matched another way.
const MATCH_EMBEDS = 'name_match:employees!employee_id(id), store_match:detachments!detachment_id(id)'

/** The filtered promotions-history read behind both the tab and its CSV export. Unordered and unlimited: each caller pages its own way. */
export function promotionsHistoryQuery(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  { direction, from, to, q }: { direction?: ReclassifyDirectionFilter; from?: string; to?: string; q?: string },
  selectOptions?: { count: 'exact' },
) {
  // Search across person name / guard code / detachment name. The database does the matching in the same read, so
  // there is no cap on how many people or stores can match.
  const search = q?.trim()
  let query = supabase
    .from('employee_classification_changes')
    .select(search ? `${COLUMNS}, ${MATCH_EMBEDS}` : COLUMNS, selectOptions)

  if (direction) query = query.eq('direction', direction)
  // Date range — PHT-day bounds (CLAUDE.md invariant #5: phtDayBoundsUtc).
  if (from) query = query.gte('changed_at', phtDayBoundsUtc(from).gteUtc)
  if (to)   query = query.lte('changed_at', phtDayBoundsUtc(to).lteUtc)

  if (search) {
    // Inside .or() the ilike wildcard is `*` (not `%`) and reserved chars ( ) , " break the grammar, so the
    // guard_code arm is only added for code-like input.
    const codeArm = /^[A-Za-z0-9 ._-]+$/.test(search) ? `guard_code.ilike.*${search}*,` : ''
    query = query
      .ilike('name_match.full_name', `%${search}%`)
      .ilike('store_match.name', `%${search}%`)
      .or(`${codeArm}name_match.not.is.null,store_match.not.is.null`)
  }
  return query
}
