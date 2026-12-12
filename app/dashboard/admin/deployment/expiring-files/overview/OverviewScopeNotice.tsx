// Server component. Shown on Overview when a cross-tab filter is active.
//
// Overview's panels are company-wide by construction — each has its own
// loader/RPC over the whole workforce. Rather than silently ignoring the
// filter (the exact bug this PR set out to fix on the other tabs), the tab
// says so and points at the per-detachment 201 page, which already carries
// the full picture for one site.
//
// PR 2 makes ONE panel an exception — the monthly-history table, which now
// takes a detachment scope. `historyIsScoped` is passed from the same value
// that decides whether the scoped table renders, so this notice can never
// claim something the tab below it contradicts. As more panels become
// scope-aware, this text narrows further; it is deliberately a list of
// exceptions rather than a blanket claim for exactly that reason.
import Link from 'next/link'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function OverviewScopeNotice({
  detachmentId,
  detachmentLabel,
  guardLabel,
  historyIsScoped = false,
}: {
  detachmentId: string | null
  detachmentLabel: string
  guardLabel: string
  /** True when the monthly-history table below is showing THIS detachment. */
  historyIsScoped?: boolean
}) {
  if (!detachmentId && !guardLabel) return null

  const named = detachmentId ? (detachmentLabel || 'the selected detachment') : (guardLabel || 'the selected guard')

  return (
    <div className="rounded-md border border-warning-border bg-warning-surface px-4 py-3">
      <p className="text-sm text-warning-fg-strong">
        <span className="font-semibold">
          {historyIsScoped
            ? 'Most panels below are company-wide.'
            : 'The panels below are company-wide.'}
        </span>{' '}
        Your filter ({named}) applies on All records, Missing docs, Renewals and
        Expiring training — not to these totals.
        {historyIsScoped && (
          <>
            {' '}
            {/* tap-ok: inline prose link mid-sentence in the notice paragraph —
                a 44px box here would break the paragraph's flow (see
                _SWEEP_RULES.md's "inline prose link" exemption). */}
            <a
              href="#history"
              className="font-medium underline"
            >
              Monthly history
            </a>{' '}
            is the exception: it is showing {detachmentLabel || 'this detachment'} only,
            with the company-wide total beside it for comparison.
          </>
        )}
      </p>
      {detachmentId && (
        <Link
          href={`/dashboard/admin/deployment/expiring-files/detachment/${detachmentId}`}
          className={cn(TAP_MD, 'mt-1.5 inline-flex items-center gap-1 text-sm font-medium text-warning-fg-strong underline')}
        >
          Open the full 201 picture for {detachmentLabel || 'this detachment'}
          <span aria-hidden="true">→</span>
        </Link>
      )}
    </div>
  )
}
