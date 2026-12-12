'use server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { requireAdmin } from '@/lib/auth'
import { loadTrainingDashboard } from '@/lib/training/dashboard-loader'

export async function exportTrainingDashboardRows(
  params: {
    scope: string[] | null
    q: string
    detachmentId: string | null
    moduleId?: string | null
    /** Active track (curriculum) chip — narrows the CSV like the module chip. */
    trackId?: string | null
    audience?: 'guards' | 'office'
  },
): Promise<Record<string, unknown>[]> {
  await requireAdminSection('training')
  // requireAdminSection admits a profile with admin_classifications but no admin role; the loader below reads every guard's training rows with the service role, so require the admin tier too (throws Forbidden).
  await requireAdmin()
  const { rows } = await loadTrainingDashboard({
    scopeDetachmentIds: params.scope,
    q: params.q,
    detachmentId: params.detachmentId,
    // The active module chip narrows the CSV too, so the download matches what
    // the admin is looking at.
    moduleId: params.moduleId ?? null,
    // Same cohort as the lens the download was started from, so the Office staff
    // CSV never spills the guard roster (or vice versa).
    audience: params.audience ?? 'guards',
  })
  // Track filter is a plain curriculum match — applied here (not in the
  // loader) to mirror the client, where it's an in-memory filter too.
  const out = params.trackId ? rows.filter((r) => r.curriculumId === params.trackId) : rows
  return out as unknown as Record<string, unknown>[]
}
