// app/dashboard/admin/manhour/dmc/[detachment_id]/[period_code]/DmcScanHistory.tsx
// The signed-copy history of this store and period (#2508): every copy ever attached, newest first, with a one-hour link.
// Copies of a sheet that was later redone are never removed: they are listed in their own group below the live sheets' copies.
// A server component: the links are minted by the page, so there is nothing to run in the browser.
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type DmcScanHistoryRow = {
  id: string
  type: string
  signedBy: string | null
  signedAt: string
  method: string
  source: string
  uploadedAt: string
  url: string | null
  /** The copy the sheet points at now (the others were replaced). */
  current: boolean
  /** The copy belongs to a sheet that was redone since (its document row is voided). */
  fromVoidedSheet?: boolean
  /** When that sheet was redone. */
  sheetVoidedAt?: string | null
}

const SOURCE_LABEL: Record<string, string> = { sa: 'the SA', admin: 'an admin', client: 'the client (online)' }

export function DmcScanHistory({ rows, failed = false }: { rows: DmcScanHistoryRow[]; failed?: boolean }) {
  // a failed read is not an empty history: say so, and keep the rest of the page
  if (failed) {
    return (
      <section className="mt-6 space-y-2 rounded-lg border bg-card p-4" aria-label="Signed copy history">
        <h2 className="text-base font-semibold">Signed copy history</h2>
        <p role="alert" className="text-sm text-destructive">Couldn&apos;t load the signed copy history — reload the page to try again.</p>
      </section>
    )
  }
  if (rows.length === 0) return null
  const liveRows = rows.filter((r) => !r.fromVoidedSheet)
  const earlierRows = rows.filter((r) => r.fromVoidedSheet)
  return (
    <section className="mt-6 space-y-2 rounded-lg border bg-card p-4" aria-label="Signed copy history">
      <h2 className="text-base font-semibold">Signed copy history</h2>
      {liveRows.length > 0 && (
        <ul className="divide-y text-sm">
          {liveRows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0 break-words">
                <span className="capitalize">{r.type.replace('_', ' ')}</span> · signed <PhtDate instant={r.signedAt} />{r.signedBy ? ` by ${r.signedBy}` : ''} ({r.method})
                {r.current ? ' · current' : ' · replaced'}
                <span className="block text-muted-foreground">Added <PhtDateTime value={r.uploadedAt} preset="medium" /> by {SOURCE_LABEL[r.source] ?? 'staff'}</span>
              </span>
              <ViewLink url={r.url} />
            </li>
          ))}
        </ul>
      )}
      {earlierRows.length > 0 && (
        <div className={cn('space-y-1', liveRows.length > 0 && 'pt-2')}>
          <h3 className="text-sm font-medium text-muted-foreground">From earlier versions of this sheet</h3>
          <ul className="divide-y text-sm">
            {earlierRows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="min-w-0 break-words">
                  <span className="capitalize">{r.type.replace('_', ' ')}</span> · signed <PhtDate instant={r.signedAt} />{r.signedBy ? ` by ${r.signedBy}` : ''} ({r.method})
                  <span className="block text-muted-foreground">
                    From a sheet that was redone{r.sheetVoidedAt ? <> on <PhtDate instant={r.sheetVoidedAt} /></> : ''} · added <PhtDateTime value={r.uploadedAt} preset="medium" /> by {SOURCE_LABEL[r.source] ?? 'staff'}
                  </span>
                </span>
                <ViewLink url={r.url} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function ViewLink({ url }: { url: string | null }) {
  return url
    ? <a href={url} target="_blank" rel="noopener" className={cn('underline inline-flex items-center', TAP_MD)}>View</a>
    : <span className="text-muted-foreground">File not available</span>
}
