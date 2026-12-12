// app/dashboard/admin/deployment/arrival-soundoffs/compliance/page.tsx
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import {
  getArrivalComplianceForWindow,
  computeChronicOffenders,
  summarizeDetachmentCompliance,
  arrivalWindowRange,
} from '@/lib/deployment-soundoff/compliance'
import { resolveChronicThreshold, ARRIVAL_CHRONIC_KEYS } from '@/lib/deployment-soundoff/settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { phtDateOf } from '@/lib/datetime/pht'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { getClaimedMovementIds, getRecentArrivalEscalations } from '@/lib/deployment-soundoff/escalations'
import ArrivalComplianceClient, { type ChronicRow, type DetRow, type RecentRow } from './ArrivalComplianceClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { EmptyState } from '@/components/ui/empty-state'
import { Panel } from '@/components/ui/panel'

export const metadata = { title: 'Arrival Sound-Off — Compliance' }


export const dynamic = 'force-dynamic'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function fmtDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  return `${MONTHS[m - 1]} ${d}, ${y}`
}

function failedFrame(e: unknown) {
  console.error('[arrival-compliance] read failed', e)
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <PageHeading title="Arrival compliance" />
      <LoadFailedAlert what="the arrival compliance figures" />
    </div>
  )
}

export default async function ArrivalCompliancePage() {
  if (!isArrivalSoundoffGloballyEnabled()) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <PageHeading title="Arrival compliance" />
        <Panel><EmptyState kind="nothing-yet" message="This page is turned off. Ask IT to turn it on." /></Panel>
      </div>
    )
  }

  // Filing a discipline case needs Deployment EDIT (the server action refuses a view-only admin), so only an editor gets the button.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')

  // Resolve the owner-tunable chronic gate.
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: settingRows, error: settingsErr, status: settingsStatus } = await (admin as any)
    .from('app_settings').select('key, value')
    .in('key', [ARRIVAL_CHRONIC_KEYS.missedThreshold, ARRIVAL_CHRONIC_KEYS.windowDays])
  // status 0 = the request never reached the server (supabase-js resolves it without an error): a failed read, not defaults.
  if (settingsErr || settingsStatus === 0) return failedFrame(new Error('Arrival compliance settings read failed'))
  const { missedThreshold, windowDays } = resolveChronicThreshold(
    (settingRows ?? []) as { key: string; value: string }[],
  )

  const today = getRequestTodayPHT()
  const { from: windowStart } = arrivalWindowRange(windowDays, today)
  // A failed read must not show as "nobody is late" or list already-charged dates as new: say so, with a Retry.
  let aggregates: Awaited<ReturnType<typeof getArrivalComplianceForWindow>>
  let claimedMovementIds: Set<string>
  let recent: Awaited<ReturnType<typeof getRecentArrivalEscalations>>
  try {
    aggregates = await getArrivalComplianceForWindow({ windowDays, today })
    claimedMovementIds = await getClaimedMovementIds(windowStart)
    recent = await getRecentArrivalEscalations(null, windowStart)
  } catch (e) {
    return failedFrame(e)
  }
  const chronic = computeChronicOffenders(aggregates, { missedThreshold, claimedMovementIds })
  const detSummary = summarizeDetachmentCompliance(aggregates, chronic)

  const chronicRows: ChronicRow[] = chronic.map((c) => ({
    guardId: c.guardId,
    guardName: c.guardName || '—',
    guardCode: c.guardCode,
    detachmentId: c.detachmentId,
    detachmentName: c.detachmentName,
    missedCount: c.unclaimedMissed.length,
    lateCount: c.late.length,
    lastMissedLabel: c.lastMissedDate ? fmtDate(c.lastMissedDate) : '—',
    recentMissedLabels: c.unclaimedMissed.slice(0, 6).map((m) => fmtDate(m.effectiveDate)),
    windowDays,
    missed: c.unclaimedMissed.map((m) => ({
      movementId: m.movementId,
      effectiveDate: m.effectiveDate,
      dateLabel: fmtDate(m.effectiveDate),
      shift: m.shift,
      deadline: m.deadline,
    })),
    late: c.late.map((l) => ({
      effectiveDate: l.effectiveDate,
      dateLabel: fmtDate(l.effectiveDate),
      shift: l.shift,
      minutesLate: l.minutesLate,
    })),
  }))

  const detRows: DetRow[] = detSummary.map((d) => ({
    detachmentId: d.detachmentId,
    detachmentName: d.detachmentName || '—',
    totalObligations: d.totalObligations,
    missedCount: d.missedCount,
    lateCount: d.lateCount,
    missedPct: Math.round(d.missedRate * 100),
    latePct: Math.round(d.lateRate * 100),
    chronicGuardCount: d.chronicGuardCount,
  }))

  const recentRows: RecentRow[] = recent.map((r) => ({
    id: r.id,
    guardId: r.guardId,
    guardName: r.guardName ?? '—',
    detachmentName: r.detachmentName ?? '—',
    blotter: r.blotterCaseNo,
    missedCount: r.missedCount,
    filedAtLabel: fmtDate(phtDateOf(r.filedAt)),
  }))

  return (
    <ArrivalComplianceClient
      windowDays={windowDays}
      missedThreshold={missedThreshold}
      chronicRows={chronicRows}
      detRows={detRows}
      recentRows={recentRows}
      canEdit={canEdit}
    />
  )
}
