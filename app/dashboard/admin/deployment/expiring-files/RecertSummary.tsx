'use client'

// app/dashboard/admin/deployment/expiring-files/RecertSummary.tsx
//
// The two places Expiring Files shows the re-certification count: the header
// chip and the "Expiring training" tab badge. page.tsx hands ExpiringFilesClient
// a PROMISE (the count is a ~270 ms full-cohort scan that used to hold up the
// whole page), and each place reads it with `use()` inside its own <Suspense>,
// so the rest of the page paints at once and these fill in. The fallbacks hold
// the resolved width so nothing around them jumps.
import { Suspense, use } from 'react'
import Link from 'next/link'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type RecertSummary = { overdue: number; dueSoon: number; href: string }
/** null = viewer lacks training access / Missing-docs tab (no promise at all); a promise resolving null = the count failed. */
export type RecertSummaryProp = Promise<RecertSummary | null> | null

const CHIP_CLASS = cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent')

function RefreshersFallbackLink() {
  return <Link href="/dashboard/admin/training/refreshers" className={CHIP_CLASS}>Training refreshers →</Link>
}

function RecertChip({ summary }: { summary: Promise<RecertSummary | null> }) {
  const recertSummary = use(summary)
  if (!recertSummary) return <RefreshersFallbackLink />
  return (
    <Link
      href={recertSummary.href}
      className={CHIP_CLASS}
      title="Guards with re-certifications coming due or overdue"
    >
      <span className="text-muted-foreground">Re-certifications:</span>
      {recertSummary.overdue === 0 && recertSummary.dueSoon === 0 ? (
        <span className="text-emerald-700">all up to date</span>
      ) : (
        <span className="flex items-center gap-1">
          {recertSummary.overdue > 0 && (
            <span className="font-semibold text-red-600">{recertSummary.overdue} overdue</span>
          )}
          {recertSummary.overdue > 0 && recertSummary.dueSoon > 0 && (
            <span className="text-muted-foreground">·</span>
          )}
          {recertSummary.dueSoon > 0 && (
            <span className="font-semibold text-amber-600">{recertSummary.dueSoon} due soon</span>
          )}
        </span>
      )}
      <span aria-hidden="true">→</span>
    </Link>
  )
}

/** Header chip. No promise = the plain Training refreshers link (as before). */
export function RecertHeaderChip({ summary }: { summary: RecertSummaryProp }) {
  if (!summary) return <RefreshersFallbackLink />
  return (
    <Suspense
      fallback={
        <span
          role="status"
          aria-busy="true"
          aria-label="Loading re-certification counts"
          className={cn(CHIP_CLASS, 'min-w-[17rem] animate-pulse bg-muted text-transparent hover:bg-muted')}
        >
          <span className="text-transparent">Re-certifications:</span>
        </span>
      }
    >
      <RecertChip summary={summary} />
    </Suspense>
  )
}

function TrainingCount({ summary }: { summary: Promise<RecertSummary | null> }) {
  const recertSummary = use(summary)
  const trainingCount = recertSummary ? recertSummary.overdue + recertSummary.dueSoon : null
  if (trainingCount == null || trainingCount <= 0) return null
  return (
    <span data-slot="tab-count" className="text-xs font-medium tabular-nums">
      {trainingCount}
    </span>
  )
}

/** Count badge on the "Expiring training" tab; renders nothing without a promise. */
export function TrainingTabBadge({ summary }: { summary: RecertSummaryProp }) {
  if (!summary) return null
  return (
    <Suspense fallback={<span aria-hidden="true" className="inline-block h-4 w-4 animate-pulse rounded bg-muted" />}>
      <TrainingCount summary={summary} />
    </Suspense>
  )
}
