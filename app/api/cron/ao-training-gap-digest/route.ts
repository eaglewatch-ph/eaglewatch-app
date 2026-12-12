// app/api/cron/ao-training-gap-digest/route.ts
//
// Vercel Cron (Mon 02:30 UTC = 10:30 PHT) weekly admin digest: Assignment
// Orders filed in the last 7 days for a guard with an incomplete/overdue
// enforced-training requirement (spec: training-assignment-gate, follow-up
// #7). Source column: guard_movement_reports.training_warning, stamped by
// submitMovement — see lib/movements/training-warning.ts. A quiet week (no
// gaps filed) is a successful skip, not a failure — buildAoTrainingGapDigest
// returns null and we never call notifyAdmins. Registry-gate early-exit on
// `enabled` only, same precedent as cron-health-digest. Bearer auth,
// admin-client guard, heartbeat, and run-outcome recording live in
// withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { aoTrainingGapDigest } from '@/lib/cron-health/registry'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { buildAoTrainingGapDigest, type AoGapLine } from '@/lib/movements/ao-training-gap-digest'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'movement.ao_training_gap_digest'
const WINDOW_DAYS = 7

export const GET = withCronHealth(aoTrainingGapDigest, async (sb) => {
  // Owner kill-switch — skip without reading the fleet. A skip is a
  // successful run (heartbeat + ok), so the watchdog doesn't page for a
  // deliberate off.
  const { data: reg } = await sb
    .from('notification_registry')
    .select('enabled')
    .eq('source', 'admin')
    .eq('key', KIND)
    .maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }

  const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString()

  // guard_movement_reports has MULTIPLE FKs to detachments (detachment_id +
  // borrowed_to_detachment_id) — the embed must be disambiguated
  // (detachments!detachment_id) or PostgREST throws PGRST201. Mirrors the
  // export-loader query in app/dashboard/admin/deployment/guard-movement/
  // export-loader.ts.
  const buildQuery = () =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sb as any)
      .from('guard_movement_reports')
      .select(
        `effective_date, training_warning,
         employees!guard_id(full_name, guard_code),
         detachments!detachment_id(name)`,
      )
      .eq('movement_type', 'assignment_order')
      .not('training_warning', 'is', null)
      .gte('created_at', since)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = await fetchAllRows<any>(buildQuery)

  const lines: AoGapLine[] = rows.map((r) => {
    const guard = r.employees as { full_name?: string | null; guard_code?: string | null } | null
    const det = r.detachments as { name?: string | null } | null
    return {
      guardName: guard?.full_name ?? '—',
      guardCode: guard?.guard_code ?? null,
      detachmentName: det?.name ?? '',
      effectiveDate: r.effective_date ?? null,
      warning: r.training_warning,
    }
  })

  const digest = buildAoTrainingGapDigest(lines)
  if (!digest) return { skipped: true, reason: 'no-gaps' }

  await notifyAdmins({
    allFailed: 'queue',
    type: KIND,
    priority: 'medium',
    resourceType: 'guard_movement_reports',
    title: digest.title,
    body: digest.body,
    payload: { count: lines.length },
  })

  return { fired: true, count: lines.length }
})
