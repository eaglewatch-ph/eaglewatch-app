'use server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { requireAdmin } from '@/lib/auth'
import { loadRefresherDueRows } from '@/lib/training/recert-admin'
import type { TrainingAudience } from '@/lib/training/dashboard-state'

/** CSV source for the Refreshers lens.
 *
 *  `detachmentId` + `audience` mirror the server scope the page itself loaded
 *  under (audience matters: `?audience=office` is a disjoint cohort, and
 *  omitting it silently exported the guard workforce instead). `q` is passed
 *  live from the client at download time, because search is applied in the
 *  browser now — the client post-filters the result for track / client /
 *  overdue-age so the file always mirrors what is on screen. */
export async function exportRefresherRows(
  params: { q: string; detachmentId: string | null; audience?: TrainingAudience },
): Promise<Record<string, unknown>[]> {
  await requireAdminSection('training')
  // requireAdminSection admits a profile with admin_classifications but no admin role; the loader below reads every guard's training rows with the service role, so require the admin tier too (throws Forbidden).
  await requireAdmin()
  const rows = await loadRefresherDueRows({
    q: params.q,
    detachmentId: params.detachmentId,
    audience: params.audience,
  })
  return rows as unknown as Record<string, unknown>[]
}
