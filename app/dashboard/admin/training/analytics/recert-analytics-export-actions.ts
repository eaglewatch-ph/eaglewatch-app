'use server'
// CSV export for the active cohort breakdown. Mirrors refresher-export-actions.ts:
// re-applies requireAdminSection('training') at export time, returns flat plain rows
// (the client ListExportMenu maps ANALYTICS_CSV_COLUMNS over them). The overdue-guard
// ROSTER stays exportable from the Refreshers lens (no duplication here).
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { requireAdmin } from '@/lib/auth'
import { loadRecertAnalytics } from '@/lib/training/recert-admin'
import { cohortRowsFor } from './recert-analytics-config'
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import type { CohortDimension } from '@/lib/training/recert-analytics'

export async function exportRecertAnalyticsRows(params: {
  clientId: string | null
  curriculumId: string | null
  audience?: TrainingAudience
  cohort: CohortDimension
}): Promise<Record<string, unknown>[]> {
  await requireAdminSection('training')
  // requireAdminSection admits a profile with admin_classifications but no admin role; the loader below reads every guard's training rows with the service role, so require the admin tier too (throws Forbidden).
  await requireAdmin()
  const a = await loadRecertAnalytics({ clientId: params.clientId, curriculumId: params.curriculumId, audience: params.audience })
  return cohortRowsFor(a, params.cohort).map((r) => ({
    cohort: r.label,
    guards: r.totalGuards,
    compliant: r.compliant,
    dueSoon: r.dueSoon,
    overdue: r.overdue,
    rate: r.rate,
  }))
}
