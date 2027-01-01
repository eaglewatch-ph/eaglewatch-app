// app/dashboard/admin/deployment/expiring-files/overview/MovementSummarySection.tsx
// Plain server-renderable component (no hooks) — renders the 5-card movement
// summary comparing the two most recent committed 201-list imports, or an
// explainer card when fewer than two imports exist yet.
import { UNCOUNTED_TOTALS_TEXT, type MovementSummary } from '@/lib/doc201/movement'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import SectionCard from './SectionCard'

type Data = { summary: MovementSummary; currLabel: string; prevLabel: string } | null

export default function MovementSummarySection({ data, pdfHref }: { data: Data; pdfHref: string }) {
  if (data == null) {
    return (
      <SectionCard title="Movement Summary" tone="muted">
        <p className="mt-1 text-sm text-muted-foreground">
          Appears once two 201-list imports have been committed — it compares the two most recent
          imports (renewed, newly expired, net change). Fewer than two 201-list imports have been
          committed so far; run the next biweekly import to light this up.
        </p>
      </SectionCard>
    )
  }

  const { summary, currLabel, prevLabel } = data
  const { netChange, leftScope } = summary
  const netTone = netChange !== null && netChange > 0 ? 'text-danger-fg' : netChange !== null && netChange < 0 ? 'text-success-fg' : 'text-foreground'
  const netValue = netChange === null ? 'Not available' : netChange > 0 ? `+${netChange}` : netChange < 0 ? `−${Math.abs(netChange)}` : '0'

  const cards: { label: string; value: string | number; sub: string; tone: string }[] = [
    // "docs cleared" = renewals that actually moved a doc out of the expired
    // set (renewedClearedDocs) — renewedDocs also counts future→future
    // renewals that never cleared anything.
    { label: 'Guards renewed', value: summary.renewedGuards, sub: `${summary.renewedClearedDocs} docs cleared`, tone: 'text-success-fg' },
    { label: 'Newly expired docs', value: summary.newlyExpiredDocs, sub: `${summary.newlyExpiredGuards} guards`, tone: 'text-danger-fg' },
    { label: 'Net change in expired', value: netValue, sub: '', tone: netTone },
    { label: 'New guards w/ expired docs', value: summary.backlogGuards, sub: `${summary.backlogDocs} docs`, tone: 'text-danger-fg' },
    { label: 'Left active scope', value: leftScope ?? 'Not available', sub: leftScope === null ? '' : 'expired docs removed', tone: 'text-foreground' },
  ]

  return (
    <SectionCard
      title="Movement Summary"
      collapsible
      openOnHash={['movement']}
      bodyId="movement-body"
      description={<p>{prevLabel} → {currLabel}</p>}
      actions={
        <Button variant="outline" asChild className={TAP_MD}>
          <a href={pdfHref} target="_blank" rel="noopener noreferrer" className={TAP_MD}>Download PDF</a>
        </Button>
      }
    >

      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {cards.map((c) => (
          <div key={c.label} className="rounded-md border px-3 py-2">
            <p className={`text-xl font-semibold tabular-nums ${c.tone}`}>{c.value}</p>
            <p className="mt-0.5 text-xs font-medium text-foreground">{c.label}</p>
            {c.sub ? <p className="text-xs text-muted-foreground">{c.sub}</p> : null}
          </div>
        ))}
      </div>

      {netChange === null ? (
        <p className="mt-3 text-xs text-muted-foreground">{UNCOUNTED_TOTALS_TEXT}</p>
      ) : (
        <details className="mt-3">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
            Reconciliation ({summary.prevTotal} → {summary.currentTotal})
          </summary>
          <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
            {summary.reconciliation.map((row, i) => (
              <li key={i} className="flex items-center justify-between gap-2 tabular-nums">
                <span>{row.label}</span>
                <span>
                  {row.delta != null && (
                    <span className={row.delta > 0 ? 'text-danger-fg' : row.delta < 0 ? 'text-success-fg' : 'text-muted-foreground'}>
                      {row.delta > 0 ? '+' : ''}
                      {row.delta}{' '}
                    </span>
                  )}
                  <span className="font-medium text-foreground">→ {row.running}</span>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </SectionCard>
  )
}
