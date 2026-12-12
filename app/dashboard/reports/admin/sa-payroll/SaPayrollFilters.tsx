'use client'

// app/dashboard/reports/admin/sa-payroll/SaPayrollFilters.tsx
//
// Secondary filters injected into the FilterBar's `extraSlots`: Period, SA,
// Reviewer, and a payroll-period date range. Mirrors
// app/dashboard/admin/clients/detachments/DetachmentSecondaryFilters.tsx.
//
// NOTE: the FilterBar renders `extraSlots` TWICE — once in the desktop control
// row and once inside the mobile filter sheet — so nothing in here may carry a
// document-unique `id`. The controls use `aria-label` (SearchableSelect's
// `ariaLabel`) instead of `<label htmlFor>`, which would bind to whichever copy
// landed in the DOM first (often the hidden one).

import { useSearchParams } from 'next/navigation'
import { cn } from '@/lib/utils'
import { useUrlParams } from '@/lib/use-url-params'
import SearchableSelect from '@/components/SearchableSelect'
import { SA_PAYROLL_SECTIONS, sectionPageParam } from '@/lib/sa-payroll/queue'
import { fmtDate } from '@/lib/movements/format'
import { TAP_MD } from '@/lib/ui/tap-target'

export type PeriodOption = {
  payroll_period_id: string
  period_code: string | null
  period_start: string | null
  period_end: string | null
}

export type SaOption = {
  sa_id: string
  sa_name: string | null
  sa_guard_code: string | null
}

export type ReviewerOption = { id: string; name: string }

type Props = {
  periods: PeriodOption[]
  sas: SaOption[]
  reviewers: ReviewerOption[]
  periodCounts: Record<string, number>
  saCounts: Record<string, number>
  /** A list whose read failed: a small note under its select instead of a silently empty list. */
  unavailable: { periods: boolean; sas: boolean; reviewers: boolean }
}

/** Shown under a select whose option list could not be read - an empty dropdown would read as "no such options". */
function ListUnavailableNote({ what }: { what: string }) {
  return (
    <p role="status" className="mt-1 text-xs text-amber-700">
      Couldn't load the {what} list — reload the page.
    </p>
  )
}

export default function SaPayrollFilters({ periods, sas, reviewers, periodCounts, saCounts, unavailable }: Props) {
  const params = useSearchParams()
  const { writeParams } = useUrlParams()

  const period = params.get('period') ?? ''
  const sa = params.get('sa') ?? ''
  const reviewer = params.get('reviewer') ?? ''
  const from = params.get('from') ?? ''
  const to = params.get('to') ?? ''
  const includeFuture = params.get('future') === '1'

  // Via useUrlParams (not useSearchParams + push) so two controls changed inside
  // one RSC round-trip build on each other's pending change instead of the
  // lagging committed value — otherwise the earlier one is silently dropped.
  function setParam(key: string, value: string | null) {
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      // A narrower set invalidates every section's page position.
      for (const s of SA_PAYROLL_SECTIONS) sp.delete(sectionPageParam(s))
    })
  }

  return (
    <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-end md:gap-2 md:flex-1 md:min-w-0">
      <div className="min-w-[170px]">
        <span className="mb-1 block text-xs text-gray-500">Payroll period</span>
        <SearchableSelect
          value={period}
          onChange={(v) => setParam('period', v || null)}
          options={periods.map((p) => ({
            value: p.payroll_period_id,
            label: p.period_code ?? '(no code)',
            hint: p.period_start ? `${fmtDate(p.period_start)} → ${fmtDate(p.period_end)}` : undefined,
            count: periodCounts[p.payroll_period_id],
          }))}
          placeholder="All periods"
          ariaLabel="Payroll period"
        />
        {unavailable.periods && <ListUnavailableNote what="period" />}
      </div>

      <div className="min-w-[190px]">
        <span className="mb-1 block text-xs text-gray-500">Security Assistant</span>
        <SearchableSelect
          value={sa}
          onChange={(v) => setParam('sa', v || null)}
          options={sas.map((s) => ({
            value: s.sa_id,
            label: s.sa_name ?? 'Unknown SA',
            hint: s.sa_guard_code ?? undefined,
            count: saCounts[s.sa_id],
          }))}
          placeholder="All SAs"
          ariaLabel="Security Assistant"
        />
        {unavailable.sas && <ListUnavailableNote what="Security Assistant" />}
      </div>

      <div className="min-w-[160px]">
        <span className="mb-1 block text-xs text-gray-500">Reviewed by</span>
        <SearchableSelect
          value={reviewer}
          onChange={(v) => setParam('reviewer', v || null)}
          options={reviewers.map((r) => ({ value: r.id, label: r.name }))}
          placeholder="Anyone"
          ariaLabel="Reviewed by"
        />
        {unavailable.reviewers && <ListUnavailableNote what="reviewer" />}
      </div>

      {/* Period date range — bounds on the payroll period's START date, so it
          works for drafts too (which have no submitted_at to range over). */}
      <div className="min-w-[150px]">
        <span className="mb-1 block text-xs text-gray-500">Periods from</span>
        <input
          type="date"
          aria-label="Periods starting on or after"
          value={from}
          max={to || undefined}
          onChange={(e) => setParam('from', e.currentTarget.value || null)}
          className={cn('h-10 w-full rounded border border-gray-300 px-2 text-sm', TAP_MD)}
        />
      </div>
      <div className="min-w-[150px]">
        <span className="mb-1 block text-xs text-gray-500">to</span>
        <input
          type="date"
          aria-label="Periods starting on or before"
          value={to}
          min={from || undefined}
          onChange={(e) => setParam('to', e.currentTarget.value || null)}
          className={cn('h-10 w-full rounded border border-gray-300 px-2 text-sm', TAP_MD)}
        />
      </div>

      {/* Periods that have not started are hidden by default — the SA can't
          submit them, so they are not work. Opt back in here (e.g. to confirm a
          newly-seeded period exists). */}
      <button
        type="button"
        onClick={() => setParam('future', includeFuture ? null : '1')}
        aria-pressed={includeFuture}
        title="Payroll periods that have not started yet are hidden by default."
        className={cn(
          'inline-flex items-center gap-1.5 self-end whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
          TAP_MD,
          'md:min-h-[40px]',
          includeFuture
            ? 'border-indigo-500 bg-indigo-100 text-indigo-800'
            : 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
        )}
      >
        <span aria-hidden>{includeFuture ? '●' : '○'}</span>
        <span>Include future periods</span>
      </button>
    </div>
  )
}
