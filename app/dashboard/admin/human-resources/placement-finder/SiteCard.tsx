'use client'
import type { ReactNode } from 'react'
import Link from 'next/link'
import { MapPin, Phone, UserCog, Users, Building2, ExternalLink, Layers, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { estimateTravelMinutes } from '@/lib/geo/travel'
import type { RankedPlacementSite } from '@/lib/placement/types'

function scoreTone(v: number) {
  return v >= 70 ? 'text-emerald-600 dark:text-emerald-400' : v >= 40 ? 'text-amber-600 dark:text-amber-400' : 'text-rose-600 dark:text-rose-400'
}
function mddbdoTone(state?: string) {
  return state === 'compliant' ? 'text-emerald-600 dark:text-emerald-400'
    : state === 'warning' ? 'text-amber-600 dark:text-amber-400'
    : state === 'noncompliant' ? 'text-rose-600 dark:text-rose-400'
    : 'text-foreground'
}

function Coverage({ label, current, required, gap }: { label: string; current?: number; required?: number; gap: number }) {
  return (
    <span className="text-muted-foreground">
      {label}{' '}
      <span className="font-medium tabular-nums text-foreground">{current ?? 0}/{required ?? 0}</span>
      {gap > 0 ? (
        <span className="font-medium text-amber-600 dark:text-amber-400"> · {gap} short</span>
      ) : (
        <span className="text-emerald-600 dark:text-emerald-400"> · ok</span>
      )}
    </span>
  )
}

/**
 * Shared site card for the Placement Finder and the Guard Fit page. Renders the
 * detachment detail (client/city/distance + est. travel time, address, on-site
 * contact, detachment commander), the live coverage line (Regulars / Relievers /
 * Work-Rest / MDDBDO), screening fails, and the roster/manning links.
 *
 * The fit-only extras are optional slots: `score` (the 0–100 fit number, top
 * right) and `breakdown` (the per-factor sub-score bars). The Placement Finder
 * omits both — only the scoring is guard-specific; every other detail is shared.
 */
export function SiteCard({
  site,
  selected,
  onSelect,
  score,
  breakdown,
  groupNames,
  searchedGuardYears,
}: {
  site: RankedPlacementSite
  selected: boolean
  onSelect: () => void
  score?: number
  breakdown?: ReactNode
  /** Sibling site names in the same consolidated detachment (excludes this one).
   *  When present, the card shows an "N sites" badge + the sibling list. */
  groupNames?: string[]
  /** The searched/selected guard's total experience (yrs), when known — drives the
   *  below-site-minimum "tenure" badge. Null for address/pin searches (no known guard). */
  searchedGuardYears?: number | null
}) {
  const failed = !!site.screening && !site.screening.pass
  const mins = estimateTravelMinutes(site.distanceKm)
  const siblings = groupNames ?? []
  const stop = (e: React.MouseEvent) => e.stopPropagation()
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={onSelect}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect() } }}
      className={cn(
        TAP_MD,
        'cursor-pointer rounded-xl border bg-card p-3 outline-none transition-shadow hover:shadow-sm focus-visible:ring-2 focus-visible:ring-ring',
        selected && 'ring-2 ring-primary',
        failed && 'opacity-60',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Link
            href={`/dashboard/admin/clients/detachments/${site.detachmentId}`}
            onClick={stop}
            className={cn(TAP_MD, 'inline-flex max-w-full items-center gap-1 font-medium hover:underline')}
          >
            <span className="truncate">{site.name}</span>
            <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          </Link>
          {siblings.length > 0 && (
            <span className="ml-1 inline-flex items-center gap-0.5 rounded bg-muted px-1 py-0.5 align-middle text-[10px] font-medium text-muted-foreground">
              <Layers className="size-2.5" aria-hidden /> {siblings.length + 1} sites
            </span>
          )}
          {searchedGuardYears != null &&
            site.minYearsExperience != null &&
            searchedGuardYears < site.minYearsExperience && (
              <span
                className="ml-1 inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 align-middle text-xs font-medium text-amber-800"
                title={`This guard has ${searchedGuardYears.toFixed(1)} yrs; this site expects a minimum of ${site.minYearsExperience} yrs.`}
              >
                <TriangleAlert className="size-3 shrink-0" aria-hidden />
                Below site min. experience ({site.minYearsExperience} yr{site.minYearsExperience === 1 ? '' : 's'})
              </span>
            )}
          <p className="truncate text-xs text-muted-foreground">
            {[site.clientName, site.city].filter(Boolean).join(' · ')}
            {site.clientName || site.city ? ' · ' : ''}
            {site.distanceKm.toFixed(1)} km
            {mins != null && <> · ~{mins} min</>}
          </p>
          {site.address && (
            <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
              <MapPin className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{site.address}</span>
            </p>
          )}
          {(site.contactName || site.contactNumber) && (
            <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
              <Phone className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{[site.contactName, site.contactNumber].filter(Boolean).join(' · ')}</span>
            </p>
          )}
          <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
            <UserCog className="size-3 shrink-0" aria-hidden />
            <span className="truncate">
              Cmdr: {site.commanderName ?? '—'}
              {site.commanderContact ? ` · ${site.commanderContact}` : ''}
            </span>
          </p>
          {siblings.length > 0 && (
            <p className="mt-0.5 flex items-start gap-1 text-xs text-muted-foreground">
              <Layers className="mt-px size-3 shrink-0" aria-hidden />
              <span className="line-clamp-2">Also covers {siblings.join(' · ')}</span>
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          {score != null && (
            <span className="flex items-baseline gap-0.5">
              <span className={cn('text-2xl font-semibold leading-none tabular-nums', scoreTone(score))}>{score}</span>
              <span className="text-[10px] text-muted-foreground">/100</span>
            </span>
          )}
          <Badge
            variant={site.need.need > 0 ? 'outline' : 'secondary'}
            className={cn('tabular-nums', site.need.need > 0 && 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300')}
          >
            need {site.need.need}
          </Badge>
        </div>
      </div>

      <div className="mt-2 rounded-lg bg-muted/40 px-2 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Coverage label="Regulars" current={site.need.onDutyRegulars} required={site.need.requiredRegulars} gap={site.need.regularGap} />
          <Coverage label="Relievers" current={site.need.currentRelievers} required={site.need.requiredRelievers} gap={site.need.relieverGap} />
        </div>
        {(site.mdBdoPattern || site.need.mddbdo != null) && (
          <div className="mt-1 flex items-center gap-3 text-muted-foreground">
            {site.mdBdoPattern && <span>Work-Rest <span className="font-medium tabular-nums text-foreground">{site.mdBdoPattern}</span></span>}
            {site.need.mddbdo != null && (
              <span>MDDBDO <span className={cn('font-medium tabular-nums', mddbdoTone(site.need.mddbdoState))}>{site.need.mddbdo.toFixed(2)}d</span></span>
            )}
          </div>
        )}
      </div>

      {failed && site.screening && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <span className="text-xs text-muted-foreground">Fails</span>
          {site.screening.failures.map((f) => (
            <Badge key={f.key} variant="outline" className="border-rose-200 bg-rose-50 capitalize text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
              {f.key}
            </Badge>
          ))}
        </div>
      )}

      {breakdown && <div className="mt-2.5 border-t pt-2.5">{breakdown}</div>}

      <div className="mt-2 flex items-center gap-3 border-t pt-2 text-xs">
        <Link
          href={`/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${site.detachmentId}`}
          onClick={stop}
          className={cn(TAP_MD, 'inline-flex items-center gap-1 text-primary hover:underline')}
        >
          <Users className="size-3.5" aria-hidden /> Open roster
        </Link>
        <Link
          href={`/dashboard/admin/clients/detachments/${site.detachmentId}?tab=manhours`}
          onClick={stop}
          className={cn(TAP_MD, 'inline-flex items-center gap-1 text-muted-foreground hover:text-foreground hover:underline')}
        >
          <Building2 className="size-3.5" aria-hidden /> Manning
        </Link>
      </div>
    </div>
  )
}
