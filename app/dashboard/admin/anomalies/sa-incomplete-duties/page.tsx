// app/dashboard/admin/anomalies/sa-incomplete-duties/page.tsx
// Drill-down for the "SA incomplete duties" card (the card itself renders no items): one row per Security Assistant
// with open sound-offs that block a payroll Submit (current period + the last 12 unsubmitted periods), then approved
// payrolls whose inputs changed after approval. Duty rows open the Open duties tab filtered by SA; drift rows open the
// DMC page. Gate: an admin who can view reports-admin (same as the Open duties tab) — NOT the classification-blind
// requireAdmin() the other drill pages use, because drift reads with the service role.

import Link from 'next/link'
import { gateSaPayrollAdminPage } from '@/lib/sa-payroll/admin-page-gate'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { buildSaIncompleteDuties, SA_INCOMPLETE_DRILL_TIMEOUT_MS, type DayUnverifiableItem } from '@/lib/dashboard/anomalies/rules/sa-incomplete-duties'
import { OPEN_DUTIES_PATH, SA_PAYROLL_ADMIN_PATH } from '@/lib/sa-payroll/anomaly-paths'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — SA Incomplete Duties' }

export const dynamic = 'force-dynamic'

const UNVERIFIABLE_REASONS: Array<{ reason: DayUnverifiableItem['reason']; text: string }> = [
  { reason: 'approver_removed', text: "the approver's account was removed" },
  { reason: 'no_approver_ticks', text: "the approver's own day reviews are missing" },
]

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ page?: string; per_page?: string }>
}) {
  const access = await gateSaPayrollAdminPage()
  if (!access) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Incomplete Duties</h1>
        <p className="mt-3 text-sm text-red-600">Not authorised.</p>
      </div>
    )
  }

  const sp = await searchParams
  const page = Math.max(1, parseInt(sp?.page ?? '1', 10) || 1)
  const perPage = Math.max(1, parseInt(sp?.per_page ?? '25', 10) || 25)

  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const nowMs = getRequestNow()
  const { result, systemicDriftCount, legacyCount, dayUnverifiable } = await buildSaIncompleteDuties(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { supabase: supabase as any, today, nowMs },
    { expandDrift: true, fresh: true, timeoutMs: SA_INCOMPLETE_DRILL_TIMEOUT_MS },
  )

  if (result.unavailable) {
    return (
      <div className="p-6 space-y-3">
        <h1 className="text-xl font-bold text-gray-900">{result.label}</h1>
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Couldn&apos;t check SA duties and approved payroll right now — nothing here can be trusted. Try again in a moment.
        </p>
      </div>
    )
  }

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={result.subtitle ?? `${result.count} flagged`}
      items={result.items}
      filename={`sa-incomplete-duties-${today}.csv`}
      page={page}
      perPage={perPage}
      banner={
        <div className="space-y-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          <p>
            Open sound-offs stop a Security Assistant&apos;s payroll period from being worked out or submitted. Click a name to
            open that SA&apos;s open duties; approved-payroll rows open the DMC.
          </p>
          <p>
            <Link href={OPEN_DUTIES_PATH} className={cn('inline-flex items-center underline', TAP_MD)}>
              See all open duties
            </Link>
          </p>
          {systemicDriftCount !== null && (
            <p>
              {systemicDriftCount} approved DMCs changed after approval — likely a settings change or a data correction (regular duty hours,
              point-event credit or idle gap). Check the payroll settings before sending anything back.
            </p>
          )}
          {UNVERIFIABLE_REASONS.map(({ reason, text }) => {
            const group = dayUnverifiable.filter((u) => u.reason === reason)
            if (group.length === 0) return null
            return (
              <p key={reason}>
                {group.length} approved {group.length === 1 ? 'payroll' : 'payrolls'} couldn&apos;t be day-checked because {text}:{' '}
                {group.map((u, i) => (
                  <span key={u.dmcId}>
                    {i > 0 && ', '}
                    <Link href={`${SA_PAYROLL_ADMIN_PATH}/${u.dmcId}`} className={cn('inline-flex items-center underline', TAP_MD)}>
                      {u.name} · {u.periodCode}
                    </Link>
                  </span>
                ))}
              </p>
            )
          })}
          {legacyCount > 0 && (
            <p>
              {legacyCount} approved {legacyCount === 1 ? 'payroll was' : 'payrolls were'} approved before change-checking
              and can&apos;t be re-checked.
            </p>
          )}
        </div>
      }
    />
  )
}
