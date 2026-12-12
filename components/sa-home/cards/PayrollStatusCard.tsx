import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getSaPayrollStatus, type SaPayrollStatus } from '@/lib/dashboard/role-home/fetchers/sa/payroll'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const STATUS_PILL: Record<
  'approved' | 'pending' | 'denied' | 'not_started',
  { label: string; className: string }
> = {
  approved:    { label: 'Approved',    className: 'bg-emerald-100 text-emerald-800 border border-emerald-200' },
  pending:     { label: 'Pending',     className: 'bg-amber-100 text-amber-800 border border-amber-200' },
  denied:      { label: 'Denied',      className: 'bg-red-100 text-red-800 border border-red-200' },
  not_started: { label: 'Not started', className: 'bg-slate-100 text-slate-600 border border-slate-200' },
}

export default async function PayrollStatusCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const result: SaPayrollStatus = ctx.employeeId
    ? await getSaPayrollStatus(supabase, ctx.employeeId)
    : {
        status: 'not_started', deadlineLabel: null, submittedAt: null,
        owedCount: 0, owedOverdueCount: 0, oldestOwedPeriodId: null, oldestOwedPeriodCode: null,
      }

  // A failed read is unknown, never "Not started" or a zero: the SA must not read "you have not
  // submitted" (or "nothing owed") off a check that did not run. Same shell as NonComplianceCard's
  // fatal-load branch: hero "—", amber text, "View all" kept so the SA can open the payroll page.
  if (result.unavailable) {
    return (
      <CardShell
        cardKey="sa-payroll"
        title="Payroll status"
        subtitle="this period"
        heroNum="—"
        severity="warn"
        viewAllHref="/dashboard/reports/securityassistant/payroll"
      >
        <p className="text-sm text-amber-700 py-1">
          Couldn&apos;t load your payroll status — this is not a zero. Open the payroll page.
        </p>
      </CardShell>
    )
  }

  const { status, deadlineLabel, owedCount, owedOverdueCount, oldestOwedPeriodId, oldestOwedPeriodCode } = result
  const pill = STATUS_PILL[status]
  const subtitle = deadlineLabel ?? 'this period'

  const heroSlot = (
    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${pill.className}`}>
      {pill.label}
    </span>
  )

  return (
    <CardShell
      cardKey="sa-payroll"
      title="Payroll status"
      subtitle={subtitle}
      heroSlot={heroSlot}
      viewAllHref="/dashboard/reports/securityassistant/payroll"
    >
      <p className="text-sm text-gray-600 py-1">
        {status === 'approved'
          ? 'Your DMC has been approved for this period.'
          : status === 'pending'
            ? 'Your DMC is pending review.'
            : status === 'denied'
              ? 'Your DMC was denied — check for revision notes.'
              : 'You have not submitted your DMC for this period.'}
      </p>
      {/* The current-period pill hides the backlog — an SA six periods behind
          would otherwise see a calm "Not started" card. Surface the debt with a
          jump to the oldest owed period. */}
      {owedCount > 0 && (
        <p className="text-sm py-1 text-rose-700">
          <span className="font-semibold">
            {owedCount} past {owedCount === 1 ? 'period' : 'periods'} not submitted
            {owedOverdueCount > 0 ? ` (${owedOverdueCount} past deadline)` : ''}.
          </span>{' '}
          {oldestOwedPeriodId && (
            <Link
              href={`/dashboard/reports/securityassistant/payroll?period=${oldestOwedPeriodId}`}
              // tap-ok: inline prose link mid-sentence inside the paragraph above
              className="font-medium underline hover:text-rose-800"
            >
              Open {oldestOwedPeriodCode ?? 'the oldest'} →
            </Link>
          )}
        </p>
      )}
    </CardShell>
  )
}
