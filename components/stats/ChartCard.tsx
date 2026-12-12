'use client'
import type { ReactNode } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { CardBoundary } from '@/components/stats/CardBoundary'
import { SegmentedScroller } from './SegmentedScroller'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { BasisDeclaration } from '@/lib/stats/basis'
import { useCardBasis } from '@/components/stats/BasisProvider'

export type ChartTable = { columns: string[]; rows: (string | number | null)[][] }
export type ChartState = 'ready' | 'loading' | 'empty' | 'error'

type Props = {
  id: string
  title: string
  tag?: 'client' | 'internal'
  hint?: ReactNode
  actions?: ReactNode
  /**
   * Which date defines this card's cohort (lib/stats/basis.ts). ONE declaration, THREE
   * readers -- the short `face` phrase under the title, the full `sentence` as the table
   * twin's caption, and the same sentence at the head of the sr-only summary. Threading
   * it from a single value is deliberate: the class-A zero-denominator bug existed
   * because a card's ring, its table twin and its summary each derived the same fact
   * separately and disagreed.
   */
  basis?: BasisDeclaration
  /** One sentence for screen readers describing the chart's key point. */
  summary?: string
  /** Copy shown when `state === 'empty'`. Defaults to the UIR-specific message. */
  emptyText?: string
  table?: ChartTable
  showTable?: boolean
  onToggleTable?: (id: string) => void
  /** Opens the "View all" detail panel for this card (Task 10b). */
  onViewAll?: (id: string) => void
  state?: ChartState
  onRetry?: () => void
  className?: string
  children: ReactNode
}

function fmt(v: string | number | null): string {
  if (v === null) return '—'
  return typeof v === 'number' ? v.toLocaleString('en-PH') : v
}

export function ChartCard({ id, title, tag, hint, actions, basis: basisOverride, summary, emptyText, table, showTable = false, onToggleTable, onViewAll, state = 'ready', onRetry, className, children }: Props) {
  // Resolved from the dashboard-wide registry keyed on this card id, so a card declares
  // its basis by rendering through this shell at all -- see components/stats/BasisProvider.
  const basis = useCardBasis(id, basisOverride)
  return (
    <Card className={cn('min-w-0', tag === 'client' && 'border-l-[3px] border-l-blue-600', className)}>
      <CardContent className="grid grid-cols-1 gap-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-[13px] font-semibold text-gray-700">
              {title}
              {tag && (
                <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide',
                  tag === 'client' ? 'bg-blue-50 text-blue-700' : 'border border-gray-200 bg-gray-50 text-gray-500')}>
                  {tag === 'client' ? 'client report' : 'internal'}
                </span>
              )}
            </h3>
            {/* The card FACE half of the declaration. Null for a cohort card sitting on
                the dashboard's default basis -- that card inherits the documented default
                rather than choosing anything, and the full sentence still reaches the
                table twin and the screen reader below. */}
            {basis?.face && <p data-basis={id} className="mt-0.5 text-[11px] leading-tight text-gray-500">{basis.face}</p>}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-gray-500">
            {hint}
            {/* A card's mode switcher is wider than the card on a phone — see SegmentedScroller. */}
            {actions && <SegmentedScroller>{actions}</SegmentedScroller>}
            {onViewAll && (
              <button type="button" onClick={() => onViewAll(id)} data-viewall={id}
                className={cn(TAP_MD, 'rounded px-2 text-xs font-medium text-blue-700 hover:underline')}>
                View all
              </button>
            )}
            {/* Only offer the twin when there IS one to show. Both `children` and the
                table render under `state === 'ready'`, so on an empty / loading /
                errored card this button was visible, focusable and completely inert —
                pressing it flipped `showTable` and nothing happened. */}
            {table && onToggleTable && state === 'ready' && (
              <button type="button" onClick={() => onToggleTable(id)} aria-pressed={showTable}
                className={cn(TAP_MD, 'rounded px-2 text-xs font-medium text-blue-700 hover:underline')}>
                {showTable ? 'Show as chart' : 'Show as table'}
              </button>
            )}
          </div>
        </div>
        {/* The ACCESSIBLE half. Two child spans rather than one interpolated string so
            each stays its own text node -- a caller's summary is still findable by its
            exact text, and the basis sentence never merges into it.

            🚨 The two halves are NOT gated alike, and that asymmetry is the point.
            `summary` is a claim ABOUT THE DATA ("3 sites are below target", "the
            SAs rate the three scales consistently"), so it may only be announced
            when there IS data. This block used to sit ABOVE the state branches and
            render in all four, so a screen reader heard a confident data sentence
            immediately before the visible words "This card didn't load" — on all 31
            cards across BOTH dashboards, since every one of them renders through
            this shell. CalibrationCard was the worst of it: its fallback summary
            asserts the SAs rate consistently, and it fires on an EMPTY card.
            `basis` is the opposite kind of sentence — it names the cohort and the
            date the card is BUILT on, which is equally true when the data is
            absent, so it keeps announcing in every state. */}
        {(basis || (summary && state === 'ready')) && (
          <p className="sr-only">
            {basis && <span>{basis.sentence}</span>}
            {summary && state === 'ready' && <span>{summary}</span>}
          </p>
        )}
        {/* Same three attributes TieredSection's SectionSkeleton carries, at card
            scale: a bare <Skeleton> announces nothing at all while it is in flight. */}
        {state === 'loading' && (
          <div aria-busy="true" aria-live="polite">
            <span className="sr-only">Loading this card…</span>
            <Skeleton className="h-40 w-full" />
          </div>
        )}
        {state === 'empty' && (
          <p className="py-8 text-center text-sm text-gray-500">{emptyText ?? 'No UIRs match these filters. Try a wider period or clear a filter.'}</p>
        )}
        {state === 'error' && (
          <div className="py-6 text-center text-sm text-gray-600">
            <p>This card didn&apos;t load. Your filters are kept.</p>
            {onRetry && <button type="button" onClick={onRetry} className={cn(TAP_MD, 'mt-2 rounded-md border px-3 text-blue-700')}>Retry</button>}
          </div>
        )}
        {/* Every card on both statistics dashboards renders through this shell, so one
            boundary here is one boundary per card — including cards not yet written.
            `onRetry` is the caller's refetch where it has one; clearing the error is
            worth trying on its own when the throw was in the render, not the data. */}
        {state === 'ready' && (
          <CardBoundary label={id} onRetry={onRetry}>
            {showTable && table ? (
              <ScrollHintRow className="-mx-1">
                <Table>
                  {/* The TABLE TWIN half. `caption-top` keeps it above the header row,
                      where a caption belongs for a screen reader reading the table. */}
                  {basis && <caption className="caption-top pb-1 text-left text-[11px] text-gray-500">{basis.sentence}</caption>}
                  {/* Keyed by INDEX, not by the column name: a repeated column NAME used
                      to be a silent React duplicate-key collision, and uir-stats'
                      TargetsCard shipped ['Target','Actual','Target'] for months. */}
                  <TableHeader><TableRow>{table.columns.map((c, i) => <TableHead key={i} className={i > 0 ? 'text-right' : ''}>{c}</TableHead>)}</TableRow></TableHeader>
                  <TableBody>
                    {table.rows.map((r, ri) => (
                      <TableRow key={ri}>{r.map((v, ci) => <TableCell key={ci} className={ci > 0 ? 'text-right tabular-nums' : ''}>{fmt(v)}</TableCell>)}</TableRow>
                    ))}
                  </TableBody>
                </Table>
              </ScrollHintRow>
            ) : children}
          </CardBoundary>
        )}
      </CardContent>
    </Card>
  )
}
