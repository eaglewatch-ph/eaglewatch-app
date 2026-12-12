// components/admin/deployment-stats/RowSourceNote.tsx
// The "where this number comes from" block under a row label when the Data
// sources toggle is on — extracted from KpiTableView so both statistics
// tables render source notes identically. No hooks, no directives.
import Link from 'next/link'
import { ExternalLink } from 'lucide-react'
import { TAP_MD } from '@/lib/ui/tap-target'

/** The link from a row to the page that shows the same numbers ("Daily Report — Suspensions"). */
export function RowSourceLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className={`inline-flex items-center gap-0.5 text-xs text-link hover:underline ${TAP_MD}`}>
      {label}
      <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
    </Link>
  )
}

export function RowSourceNote({
  text,
  amber = false,
  note,
  href,
  hrefLabel,
}: {
  text: string
  /** Amber = the registry flags this row undocumented / caveated. */
  amber?: boolean
  /** Optional second line rendered sky (the KPI tab's fill note). */
  note?: string
  href?: string
  hrefLabel?: string
}) {
  return (
    <span
      className={`mt-0.5 block max-w-[10rem] md:max-w-[16rem] whitespace-normal text-xs font-normal not-italic leading-tight ${
        amber ? 'text-warning-fg' : 'text-muted-foreground'
      }`}
    >
      {text}
      {note && <span className="mt-0.5 block text-info-fg">{note}</span>}
      {href && hrefLabel && (
        <>
          {' '}
          <RowSourceLink href={href} label={hrefLabel} />
        </>
      )}
    </span>
  )
}
