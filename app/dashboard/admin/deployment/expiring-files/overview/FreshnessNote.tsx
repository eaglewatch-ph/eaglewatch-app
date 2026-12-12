// app/dashboard/admin/deployment/expiring-files/overview/FreshnessNote.tsx
// Server component (no 'use client') — the Overview header line.
//
// Replaces the old single "Last import: <date>" line, which was wrong whenever
// an export dropped an optional column: the header claimed the newest import
// date for all eight document types even though the dropped ones still held
// values from an older file. Now every type states the import its dates
// actually came from, and any type behind the newest import reads amber.
//
// Chips deep-link into the filtered All records tab, matching ExpiringStripSection.
import Link from 'next/link'
import { DOC201_LESC_KEY, type Doc201GridKey } from '@/lib/doc201/expiry'
import type { Doc201Freshness } from '@/lib/doc201/freshness'
import {
  chipDateLabel, chipTitle, importStaleness, laggingSentence, lastImportLine, lastImportCountsLine, unfinishedImportNotice,
  type LastImportCounts, type UnfinishedImportCounts,
} from '@/lib/doc201/freshness-labels'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

function UnfinishedNotice({ unfinished, canEdit }: { unfinished: UnfinishedImportCounts; canEdit: boolean }) {
  const notice = unfinishedImportNotice(unfinished, canEdit)
  if (!notice) return null
  return (
    <p className="text-xs text-warning-fg">
      {notice.text}
      {notice.href && notice.linkText && (
        <>
          {' '}
          <Link href={notice.href} className={cn(TAP_MD, 'underline')}>
            {notice.linkText}
          </Link>
        </>
      )}
    </p>
  )
}

export default function FreshnessNote({
  freshness,
  today,
  typeIdByKey,
  newestStats = null,
  unfinished = { stopped: 0, superseded: 0 },
  canEdit = false,
}: {
  freshness: Doc201Freshness
  /** PHT today, for the "N days ago" reading and the chip year rule. */
  today: string
  typeIdByKey: Partial<Record<Doc201GridKey, string>>
  /** The newest committed batch's recorded counters, for the counts line. */
  newestStats?: LastImportCounts | null
  /** Unfinished imports by kind (plain counts; 'saving' is not included). */
  unfinished?: UnfinishedImportCounts
  /** Whether the viewer may open the Import page's Finish / Discard. */
  canEdit?: boolean
}) {
  const { newestData, types } = freshness

  if (!newestData) {
    // The notice does not depend on a committed import: a first-ever import
    // that stopped halfway has no newest date yet.
    return (
      <div className="space-y-1.5">
        <p className="text-xs text-muted-foreground">No 201 list imported yet</p>
        <UnfinishedNotice unfinished={unfinished} canEdit={canEdit} />
      </div>
    )
  }

  const { daysAgo, stale } = importStaleness(freshness, today) ?? { daysAgo: 0, stale: false }
  const behind = laggingSentence(freshness)
  const counts = lastImportCountsLine(newestStats)

  return (
    <div className="space-y-1.5">
      <p className={`text-xs ${stale ? 'text-warning-fg' : 'text-muted-foreground'}`}>
        {lastImportLine(newestData, daysAgo, stale)}
        {counts ? ` — ${counts}` : ''}
      </p>

      <UnfinishedNotice unfinished={unfinished} canEdit={canEdit} />

      {behind && <p className="text-xs text-warning-fg">{behind}</p>}

      <div className="flex flex-wrap gap-1.5">
        {types.map((t) => {
          const cls = t.lagging
            ? 'border-warning-border bg-warning-surface text-warning-fg hover:bg-warning-bg'
            : 'bg-muted text-muted-foreground hover:bg-accent'
          const body = (
            <>
              {t.label} · {t.dataAsOf ? chipDateLabel(t.dataAsOf, today) : 'never'}
            </>
          )
          const className = `inline-flex items-center rounded-full border px-2.5 py-1 text-xs ${cls}`
          const title = chipTitle(t, newestData.asOf)
          // LESC has no document_types row (it lives on employees) — same
          // link/span split ExpiringStripSection makes.
          const typeId = t.key === DOC201_LESC_KEY ? undefined : typeIdByKey[t.key]
          return typeId ? (
            <Link key={t.key} href={`?tab=records&type=${typeId}`} className={cn(TAP_MD, className)} title={title}>
              {body}
            </Link>
          ) : (
            <span key={t.key} className={className.replace(/ hover:bg-\S+/, '')} title={title}>
              {body}
            </span>
          )
        })}
      </div>
    </div>
  )
}
