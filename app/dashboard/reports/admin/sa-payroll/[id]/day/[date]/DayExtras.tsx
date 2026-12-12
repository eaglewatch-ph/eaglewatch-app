import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { AssignedStoresPanel } from '@/components/reports/sa-payroll/AssignedStoresPanel'
import { loadAssignedStores, type AssignedStoresResult } from '@/lib/sa-payroll/assigned-stores'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { loadOpenFlagsForDmc } from '@/lib/sa-payroll/day-flags-read'
import { FLAG_NOT_PENDING } from '@/lib/sa-payroll/day-flag-copy'
import { saPayrollDayPrintHref } from '@/lib/sa-payroll/hrefs'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { loadReviewerNames } from '@/app/dashboard/reports/admin/sa-payroll/queue-loader'
import FlagDayPanel from './FlagDayPanel'

export type DayExtrasProps = {
  dmcId: string
  saId: string
  workDate: string
  /** The day's visits, or null when loading them failed. */
  visits: DayVisit[] | null
  /** Reports-admin edit access AND not the viewer's own DMC (the same condition that shows the review bar). */
  canManage: boolean
  /** Submitted and still pending. */
  pending: boolean
}

/**
 * PR 2 additions to the admin day page. Mounted ONCE, on the day page itself (never inside the detail page's "remaining days" disclosure: it reads the
 * assignment table per day). Holds the assigned stores (planned vs actual) and the day's flag (open flags only). The A2 print link opens the PDF route (same gate as the page, so every viewer of the page sees it).
 */
export default async function DayExtras({ dmcId, saId, workDate, visits, canManage, pending }: DayExtrasProps) {
  const admin = hasAdminClient() ? createAdminClient() : null
  const reader = admin ?? (await createClient())
  const [stores, flagsRes] = await Promise.all([
    admin ? loadAssignedStores(admin, saId, workDate) : Promise.resolve<AssignedStoresResult>({ ok: false }),
    loadOpenFlagsForDmc(reader, dmcId),
  ])
  const flag = flagsRes.ok ? flagsRes.flags.find((f) => f.workDate === workDate) ?? null : null
  const names = flag && admin ? await loadReviewerNames(admin, [flag.flaggedBy]) : {}
  const canFlag = canManage && pending
  const hiddenReason = canManage && !pending ? FLAG_NOT_PENDING : null
  // Viewers who can't review see no review UI: with no right to manage and nothing flagged there is no flag section at all.
  // An existing flag is information, so it stays visible read-only (canFlag / canClear false).
  const showFlagSection = canManage || flag !== null

  return (
    <>
      <AssignedStoresPanel stores={stores} visits={visits} />
      <div className="flex flex-wrap gap-2 text-xs">
        <a
          href={saPayrollDayPrintHref(dmcId, workDate)}
          target="_blank"
          rel="noreferrer"
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 bg-white hover:bg-zinc-50 text-zinc-700 ${TAP_ALWAYS}`}
        >
          Print A2 form
        </a>
      </div>
      {showFlagSection && (
        <section aria-labelledby="day-flag-h" className="space-y-2">
          <h2 id="day-flag-h" className="text-base font-semibold text-gray-900">Flag this day</h2>
          {flagsRes.ok ? (
            <FlagDayPanel
              dmcId={dmcId}
              workDate={workDate}
              flag={flag ? { id: flag.id, note: flag.note, flaggedByName: names[flag.flaggedBy] ?? 'An admin', flaggedAt: flag.flaggedAt } : null}
              canFlag={canFlag}
              canClear={canManage}
              hiddenReason={hiddenReason}
            />
          ) : (
            <p role="status" className="text-sm text-gray-600">Couldn&apos;t load the flag for this day — reload to try again.</p>
          )}
        </section>
      )}
    </>
  )
}
