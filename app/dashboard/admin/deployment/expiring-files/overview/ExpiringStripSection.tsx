// app/dashboard/admin/deployment/expiring-files/overview/ExpiringStripSection.tsx
// Server component (no 'use client') — cumulative 7/14/30-day expiring-soon
// chips. Chips are next/link Links so clicking jumps straight to the
// matching filtered slice of the All records tab.
import Link from 'next/link'
import { STRIP_WINDOWS, type ExpiringStrip } from '@/lib/doc201/strip'
import { DOC201_LESC_KEY, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import SectionCard from './SectionCard'
import { expiringLicenceHref, expiringRecordsHref } from './due-by-month-links'

export default function ExpiringStripSection({
  strip,
  typeIdByKey,
}: {
  strip: ExpiringStrip
  typeIdByKey: Partial<Record<Doc201GridKey, string>>
}) {
  return (
    <SectionCard
      title="Expiring soon"
      description={
        <p>
          Documents due within 7 / 14 / 30 days. Click a chip to open the matching records.{' '}
          <a href="#by-detachment" className={cn(TAP_MD, 'inline-flex items-center font-medium text-link hover:underline')}>See by detachment</a>
        </p>
      }
    >
      <div className="mt-3 space-y-2">
        {STRIP_WINDOWS.map((w) => {
          const bucket = strip[w]
          const byType = Object.entries(bucket.byType) as [Doc201GridKey, number][]
          byType.sort((a, b) => b[1] - a[1])
          // The total counts licence expiries from the employee record, which the records list cannot show: say how many records it opens.
          const licences = bucket.byType[DOC201_LESC_KEY] ?? 0
          const opens = bucket.total - licences
          const opensNote = licences > 0 ? `opens ${opens} (documents only)` : null
          return (
            <div key={w} className="flex flex-wrap items-center gap-1.5">
              <Link
                href={expiringRecordsHref(w)}
                title={licences > 0 ? `Opens ${opens} ${opens === 1 ? 'record' : 'records'}; licence dates come from the employee record` : undefined}
                className={cn(TAP_MD, 'inline-flex items-center rounded-full border border-warning-border bg-warning-surface px-2.5 py-1 text-xs font-medium text-warning-fg hover:bg-warning-bg')}
              >
                ≤{w}d · {bucket.total}
              </Link>
              {/* Visible, not only a title (touch and keyboard users get no hover): the headline tile's and the calendar's wording. */}
              {opensNote && <span data-testid={`strip-opens-${w}`} className="text-xs text-muted-foreground">{opensNote}</span>}
              {byType.map(([key, n]) => {
                const label = DOC201_GRID_SHORT_LABELS[key]
                if (key === DOC201_LESC_KEY) {
                  // The licence count opens the Licences list for this window (same predicate as the figure, renewals in review kept).
                  return (
                    <Link
                      key={key}
                      href={expiringLicenceHref(w)}
                      aria-label={`Licence: ${n} guard${n === 1 ? '' : 's'} due within ${w} days, open the Licences list`}
                      title="Security licence expiry (from the employee record): opens the Licences list"
                      className={cn(TAP_MD, 'inline-flex items-center rounded-full border bg-muted px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent')}
                    >
                      Licence: {n} →
                    </Link>
                  )
                }
                const typeId = typeIdByKey[key]
                return (
                  <Link
                    key={key}
                    href={typeId ? `?tab=records&window=${w}&type=${typeId}` : `?tab=records&window=${w}`}
                    className={cn(TAP_MD, 'inline-flex items-center rounded-full border bg-muted px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent')}
                  >
                    {label} {n}
                  </Link>
                )
              })}
            </div>
          )
        })}
      </div>
    </SectionCard>
  )
}
