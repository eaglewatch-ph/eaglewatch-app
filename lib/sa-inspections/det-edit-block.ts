// lib/sa-inspections/det-edit-block.ts
// "May the viewer edit this Detachment Inspection right now?" for the detail page. The same rule the server actions and the DB guard
// enforce (det-visit.ts detEditWindowError + a locked DMC for the period holding the anchor), computed up front so the page can show the fixed
// refusal copy instead of an edit form that would only fail on save. Advisory: updateSAInspectionDet / the trigger stay the authority.
// The admin tier edits any time (null). A failed lookup is 'unknown', never "allowed".

import { loadVisitLock, visitLockFor } from '@/lib/sa-payroll/visit-lock'
import { detEditAnchor, detEditWindowError } from './det-visit'

export type DetEditBlock = null | 'too_old' | 'period_locked' | 'unknown'

export async function detEditBlock(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  row: { sa_id: string | null; visit_date: string | null; submitted_at: string },
  opts: { isAdmin: boolean; today: string },
): Promise<DetEditBlock> {
  if (opts.isAdmin) return null
  const anchor = detEditAnchor(row)
  if (detEditWindowError(anchor, opts.today)) return 'too_old'
  if (!row.sa_id) return 'unknown'
  const data = await loadVisitLock(supabase, row.sa_id, opts.today)
  if (data.state === 'unknown') return 'unknown'
  return visitLockFor(data.rows, anchor).state === 'none' ? null : 'period_locked'
}
