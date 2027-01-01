// app/dashboard/admin/deployment/expiring-files/overview/BatchTrendSection.tsx
// Server component — expired-backlog trend across committed 201 imports, with
// a dashed burn-down projection. Renders from 2 batches up (3 exist as of
// 2026-08-06); hidden below that, because a single point is not a trend.
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import { projectBacklog, compareBacklogPoints, type BacklogPoint } from '@/lib/doc201/backlog-trend'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import { phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import type { CommittedBatchLite } from './queries'

/** A plotted point plus the batch it came from, so the card can find that
 *  batch's own movement counters without matching on `date` — which is not
 *  unique (see `BacklogPoint.importedAt`). */
export interface BatchTrendPoint extends BacklogPoint {
  batchId: string
  importedAt: string
}

/** Oldest -> newest, only batches carrying a total. `file_date` is the list's
 *  own as-of date; imported_at is the fallback when the file had no date — and
 *  the tiebreak when two batches share a file_date, because the caller hands
 *  these over newest-first (`getCommittedBatches` orders by `imported_at DESC`)
 *  and a date-only sort is stable, so the pair would stay reversed. That is
 *  exactly what made the vs-previous delta read +980 against 2026-07-23's
 *  older import instead of +149 against its newer one. */
export function toBacklogPoints(batches: CommittedBatchLite[]): BatchTrendPoint[] {
  return batches
    .map((b) => ({
      batchId: b.id,
      importedAt: b.importedAt,
      date: b.fileDate ?? phtDateOf(b.importedAt),
      total: b.stats?.totalExpiredActiveScope,
    }))
    .filter((p): p is BatchTrendPoint => typeof p.total === 'number')
    .sort(compareBacklogPoints)
}

/** Names the two imports the vs-previous delta differences, for the line under
 *  it. Normally the two as-of dates; when both sit on ONE as-of date (HR has
 *  exported the same date twice) that would read as a comparison of a list with
 *  itself, so the commit dates identify them instead. */
export function deltaPairLabel(prev: BatchTrendPoint, latest: BatchTrendPoint): string {
  if (prev.date !== latest.date) {
    return `${fileDateLabel(prev.date)} → ${fileDateLabel(latest.date)}`
  }
  return (
    `both ${fileDateLabel(prev.date)} · imported ` +
    `${fileDateLabel(phtDateOf(prev.importedAt))} → ${fileDateLabel(phtDateOf(latest.importedAt))}`
  )
}

/** "Jul 23, 2026 was imported twice — both sit on one point of the line."
 *  Null when every import has the line to itself.
 *
 *  The trend's own subtext already hints at this ("4 imports across 27 days
 *  (3 distinct dates)"), but only as a count — the reader is left to work out
 *  WHICH date doubled up, and that is the thing that explains a flat step in
 *  the sparkline and a delta measured across two lists of the same day. */
export function duplicateDateNote(points: BatchTrendPoint[]): string | null {
  const counts = new Map<string, number>()
  for (const p of points) counts.set(p.date, (counts.get(p.date) ?? 0) + 1)
  const repeated = [...counts.entries()]
    .filter(([, n]) => n > 1)
    .sort(([a], [b]) => a.localeCompare(b))
  if (repeated.length === 0) return null

  if (repeated.length === 1) {
    const [date, n] = repeated[0]
    return n === 2
      ? `${fileDateLabel(date)} was imported twice — both sit on one point of the line.`
      : `${fileDateLabel(date)} was imported ${n} times — all sit on one point of the line.`
  }

  const named = repeated.slice(0, 2).map(([d]) => fileDateLabel(d))
  const rest = repeated.length - named.length
  const list = rest > 0
    ? `${named.join(', ')} and ${rest} more date${rest === 1 ? '' : 's'}`
    : `${named[0]} and ${named[1]}`
  return `${list} were each imported more than once — repeated dates share a point on the line.`
}

/** Batches whose expired total could not be counted (stored null). A batch with no key at all predates the total. */
function uncountedBatches(batches: CommittedBatchLite[]): CommittedBatchLite[] {
  return batches.filter((b) => b.stats?.totalExpiredActiveScope === null)
}

/** Names the imports left off the line because their total could not be counted; null when none was. A file
 *  date that another import shares does not say which one, so that one also carries its import time. */
export function uncountedNote(batches: CommittedBatchLite[]): string | null {
  const dateOf = (b: CommittedBatchLite) => b.fileDate ?? phtDateOf(b.importedAt)
  const dates = uncountedBatches(batches)
    .sort((a, b) => dateOf(a).localeCompare(dateOf(b)) || Date.parse(a.importedAt) - Date.parse(b.importedAt))
    .map((b) => {
      const label = fileDateLabel(dateOf(b))
      return batches.some((other) => other !== b && dateOf(other) === dateOf(b))
        ? `${label} (imported ${formatPhtDateTime(b.importedAt, 'medium')})`
        : label
    })
  if (dates.length === 0) return null
  if (dates.length === 1) return `Left out: the import of ${dates[0]}. Its expired total could not be counted.`
  return `Left out: the imports of ${dates.slice(0, -1).join(', ')} and ${dates[dates.length - 1]}. Their expired totals could not be counted.`
}

export default function BatchTrendSection({ batches }: { batches: CommittedBatchLite[] }) {
  const points = toBacklogPoints(batches)
  if (points.length < 2) return null

  const projection = projectBacklog(points)
  const latest = points[points.length - 1]
  const prev = points[points.length - 2]
  const net = latest.total - prev.total
  const netLabel = net > 0 ? `+${net}` : net < 0 ? `−${Math.abs(net)}` : '0'
  const netTone = net > 0 ? 'text-danger-fg' : net < 0 ? 'text-success-fg' : 'text-foreground'

  // Latest batch's own movement counters, when the importer recorded them.
  // Matched by id — matching on `date` picked whichever same-date batch the
  // query happened to return first, which is not necessarily this point's.
  const duplicateNote = duplicateDateNote(points)
  const leftOutNote = uncountedNote(batches)

  // Not "Latest import" when a later-committed one was left out for want of a total.
  const newerLeftOut = uncountedBatches(batches).some((b) => Date.parse(b.importedAt) > Date.parse(latest.importedAt))
  const latestBatch = newerLeftOut ? undefined : batches.find((b) => b.id === latest.batchId)
  const renewed = latestBatch?.stats?.renewed
  const newlyExpired = latestBatch?.stats?.newlyExpired

  return (
    // Collapsed by default (the Overview now leads with the follow-up work): the summary keeps the one figure
    // people look for, the latest total and its change; the sparkline and projection open under it.
    <details className="group rounded-lg border bg-card p-4">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-2">
          <span aria-hidden className="text-xs text-muted-foreground group-open:hidden">▸</span>
          <span aria-hidden className="hidden text-xs text-muted-foreground group-open:inline">▾</span>
          <h2 className="text-base font-semibold">Expired backlog trend</h2>
        </span>
        <span className="text-xs tabular-nums text-muted-foreground">
          {latest.total} expired{newerLeftOut ? ` on the ${fileDateLabel(latest.date)} list` : ''} · <span className={netTone}>{netLabel} vs previous</span>
        </span>
      </summary>
      <div className="mt-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs text-muted-foreground">
            Total expired 201 docs (active guards) at each committed import — {points.length} imports,{' '}
            {fileDateLabel(points[0].date)} → {fileDateLabel(latest.date)}.
          </p>
          {duplicateNote && <p className="mt-1 text-xs text-muted-foreground">{duplicateNote}</p>}
          {leftOutNote && <p className="mt-1 text-xs text-muted-foreground">{leftOutNote}</p>}
        </div>
        <div className="flex items-center gap-3">
          <TrendSparkline
            points={points.map((p) => p.total)}
            projected={projection?.projected ?? []}
            minPoints={2}
            width={120}
            height={32}
            // Neutral while the verdict is withheld — red/green here would
            // restate the claim the label is deliberately not making.
            color={
              projection?.verdict === 'clears'
                ? 'text-success-fg'
                : projection?.verdict === 'not-shrinking'
                  ? 'text-danger-fg'
                  : 'text-muted-foreground'
            }
          />
          <div className="text-right">
            <p className="text-xl font-semibold tabular-nums text-foreground">{latest.total}</p>
            <p className={`text-xs font-medium tabular-nums ${netTone}`}>{netLabel} vs previous</p>
            {/* Which two imports "previous" means — on the card, not on hover,
                because two of them can share an as-of date. The totals stay in
                the tooltip so the visible line holds one fact. */}
            <p
              className="text-xs tabular-nums text-muted-foreground"
              title={
                `${prev.total.toLocaleString()} expired on the ${fileDateLabel(prev.date)} list ` +
                `→ ${latest.total.toLocaleString()} on the ${fileDateLabel(latest.date)} list`
              }
            >
              {deltaPairLabel(prev, latest)}
            </p>
          </div>
        </div>
      </div>

      <p className="mt-3 text-xs text-muted-foreground">
        {projection
          ? projection.label
          : 'Not enough committed imports yet to project a clearance date.'}
        {renewed != null && newlyExpired != null ? (
          <span className="text-muted-foreground">
            {' '}· Latest import: {renewed} renewed, {newlyExpired} newly expired.
          </span>
        ) : null}
      </p>
    </details>
  )
}
