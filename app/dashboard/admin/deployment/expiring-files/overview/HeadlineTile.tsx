// app/dashboard/admin/deployment/expiring-files/overview/HeadlineTile.tsx
//
// One tile of the Overview headline row: label, the big figure with its unit, one secondary line, an optional note (the backlog target) and an
// optional "Print pack" action. The whole tile is a link to where the number can be followed up. Pure markup over a HeadlineTileModel
// (headline-tiles.ts), so it renders on either side of the RSC boundary (ChasePackButton is its own client island).
//
// A failed read shows the fixed word "unavailable" in place of the figure — and the tile stays a link, because the list it points at may still
// load. The "Print pack" action sits BESIDE the tile's link, never inside it (a button in a link is invalid and a click would do both).
import Link from 'next/link'
import { Skeleton } from '@/components/ui/skeleton'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import ChasePackButton from '../ChasePackButton'
import { HEADLINE_UNAVAILABLE, type HeadlineTileModel, type HeadlineTone } from './headline-tiles'
import KeepParamsLink from './KeepParamsLink'

const DETAIL_TONE: Record<HeadlineTone, string> = {
  worse: 'text-danger-fg',
  better: 'text-success-fg',
  neutral: 'text-muted-foreground',
}

export default function HeadlineTile({ tile }: { tile: HeadlineTileModel }) {
  const unavailable = tile.value == null
  const LinkTag = tile.keepParams ? KeepParamsLink : Link
  const dropProps = tile.keepParams && tile.dropParams ? { drop: tile.dropParams } : {}
  return (
    <div data-testid={`headline-tile-${tile.id}`} className="flex min-w-0 flex-col rounded-lg border bg-card">
      <LinkTag href={tile.href} {...dropProps} className={cn(TAP_MD, 'block min-w-0 flex-1 rounded-lg px-3 py-3 hover:bg-muted')}>
        <span className="block text-xs font-medium text-muted-foreground">{tile.label}</span>
        {unavailable ? (
          <span role="status" className="mt-1 block text-sm font-medium text-muted-foreground">{HEADLINE_UNAVAILABLE}</span>
        ) : (
          <span className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
            <span className="text-2xl font-bold tabular-nums text-foreground">{tile.value}</span>
            <span className="text-xs text-muted-foreground">{tile.unit}</span>
          </span>
        )}
        {tile.detail && <span className={cn('mt-0.5 block text-xs font-medium tabular-nums', DETAIL_TONE[tile.detailTone])}>{tile.detail}</span>}
        {tile.note && <span className="mt-0.5 block text-xs text-muted-foreground">{tile.note}</span>}
        {!unavailable && tile.linkNote && <span className="mt-0.5 block text-xs text-muted-foreground">{tile.linkNote}</span>}
      </LinkTag>
      {!unavailable && tile.licenceLink && (
        <div className="px-3 pb-2">
          {/* BESIDE the tile link (a link cannot nest in one): the licence part of the figure opens the Licences list, as in the calendar. */}
          <Link
            href={tile.licenceLink.href}
            aria-label={tile.licenceLink.ariaLabel}
            title="Security licence expiry (from the employee record): opens the Licences list"
            className={cn(TAP_MD, 'inline-flex items-center text-xs text-muted-foreground hover:text-link hover:underline')}
          >
            {tile.licenceLink.label}
          </Link>
        </div>
      )}
      {tile.pack && (
        <div className="flex flex-wrap items-center gap-x-2 px-3 pb-2">
          {/* The all-detachments pack takes about a minute to build, so it goes through the same progress button as the By detachment table
              rather than a link into a blank tab. */}
          <ChasePackButton
            href={tile.pack.href}
            label={tile.pack.label}
            title="One PDF: cover index + a chase list for every detachment with expired or expiring documents. Takes about a minute."
            fallbackFilename="201-chase-pack.pdf"
            className="inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-xs font-medium text-link hover:underline"
          />
        </div>
      )}
    </div>
  )
}

/** The tile's placeholder while its own read streams in: same box, so the row does not jump and one slow read holds nothing else. */
export function HeadlineTileSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="min-h-[5.5rem] rounded-lg border bg-card px-3 py-3">
      <Skeleton className="h-3 w-28" />
      <Skeleton className="mt-2 h-7 w-16" />
      <Skeleton className="mt-2 h-2.5 w-24" />
    </div>
  )
}
