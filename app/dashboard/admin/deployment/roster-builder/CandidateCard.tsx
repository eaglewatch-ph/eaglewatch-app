'use client'
import Link from 'next/link'
import {
  MapPin,
  Clock,
  ExternalLink,
  Hash,
  ArrowRightLeft,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  CalendarClock,
} from 'lucide-react'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { FitScoreBreakdown } from '@/app/dashboard/admin/human-resources/fit/FitScoreBreakdown'
import { estimateTravelMinutes } from '@/lib/geo/travel'
import type { RosterCandidate } from '@/lib/roster/types'

/** Convert a snake_case status key to a human-readable label. */
function humanizeStatus(status: string): string {
  return status
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

/** Pick a status badge color variant. */
function statusVariant(status: string): string {
  if (status === 'on_duty') return 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300'
  if (status === 'reserve') return 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-300'
  if (['for_ojt', 'for_interview', 'new_guard'].includes(status)) return 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300'
  return 'border-border bg-muted/40 text-muted-foreground'
}

/** Color-grade the overall fit score: ≥85 emerald, 70–84 amber, <70 rose. */
function fitScoreTone(v: number): string {
  if (v >= 85) return 'text-emerald-600 dark:text-emerald-400'
  if (v >= 70) return 'text-amber-600 dark:text-amber-400'
  return 'text-rose-600 dark:text-rose-400'
}

interface Props {
  candidate: RosterCandidate
  checked: boolean
  onToggle: () => void
  /** When true, show source-balance chip and overqualified badge (for transfers group). */
  showSource?: boolean
  /** Deployment edit right. Without it the "File assignment order" link is hidden: it deep-links to the movement form, which a viewer can't use. */
  canEdit: boolean
}

export function CandidateCard({ candidate, checked, onToggle, showSource, canEdit }: Props) {
  const c = candidate
  const travelMin = estimateTravelMinutes(c.distanceKm)
  const disciplineScore = c.fit.subscores.find((s) => s.key === 'discipline')?.value ?? null

  return (
    <div
      className={cn(
        'flex gap-3 rounded-xl border p-3 transition-colors',
        checked
          ? 'border-primary/40 bg-primary/5'
          : 'border-border bg-card hover:bg-muted/30',
      )}
    >
      {/* Checkbox — a real 44x44 <label> box, not a hit slop. The glyph sits at
          the TOP of the card (`pt-0.5`), so a slop centred on it would poke
          ~22px above the card and steal taps from the card before it, which is
          exactly what #1004 measured on the queue card list. The box starts
          where `pt-0.5` puts it and has no overhang. */}
      <label
        htmlFor={`candidate-${c.guardId}`}
        className={cn(TAP_ICON_MD, 'flex shrink-0 items-start justify-center pt-0.5')}
      >
        {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
        <Checkbox
          id={`candidate-${c.guardId}`}
          checked={checked}
          onCheckedChange={onToggle}
          aria-label={`Select ${c.fullName}`}
        />
      </label>

      {/* Card body: flex row — info left, fit score right */}
      <div className="min-w-0 flex-1 flex gap-3">
        {/* Left: all info */}
        <div className="min-w-0 flex-1 space-y-2">
          {/* Row 1: name + status + overqualified badge */}
          <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
            <Link
              href={`/dashboard/admin/human-resources/employees/${c.guardId}`}
              className={cn(TAP_MD, 'inline-flex items-center md:inline text-sm font-semibold hover:underline')}
            >
              {c.fullName}
              <ExternalLink className="ml-1 inline size-3 text-muted-foreground" aria-hidden />
            </Link>

            {c.guardCode && (
              <span className="flex items-center gap-0.5 text-xs text-muted-foreground tabular-nums">
                <Hash className="size-3" aria-hidden />
                {c.guardCode}
              </span>
            )}

            <Badge
              variant="outline"
              className={cn('text-xs capitalize', statusVariant(c.status))}
            >
              {humanizeStatus(c.status)}
            </Badge>

            {showSource && c.overqualifiedAtSource && (
              <Badge
                variant="outline"
                className="border-amber-200 bg-amber-50 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300"
              >
                Over-qualified at source
              </Badge>
            )}

            {disciplineScore !== null && disciplineScore < 100 && (
              <Badge
                variant="outline"
                className="border-rose-200 bg-rose-50 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
              >
                Has discipline issues
              </Badge>
            )}
          </div>

          {/* Row 2: distance + travel + availability */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-1">
              <MapPin className="size-3" aria-hidden />
              {c.distanceKm != null ? (
                <span className="tabular-nums">{c.distanceKm.toFixed(1)} km</span>
              ) : (
                <span className="italic">home not geocoded</span>
              )}
            </span>

            {travelMin != null && (
              <span className="flex items-center gap-1">
                <Clock className="size-3" aria-hidden />
                <span className="tabular-nums">~{travelMin} min</span>
              </span>
            )}

            {c.availabilityDate && (
              <span className="flex items-center gap-1 text-amber-700 dark:text-amber-400">
                <CalendarClock className="size-3" aria-hidden />
                Available {c.availabilityDate}
              </span>
            )}
          </div>

          {/* Row 3: Fit score breakdown */}
          <FitScoreBreakdown fit={c.fit} compact />

          {/* Row 4: Screening result */}
          {c.screening != null && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {c.screening.pass ? (
                <span className="flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="size-3.5" aria-hidden />
                  Eligible
                </span>
              ) : (
                <>
                  <span className="flex items-center gap-1 font-medium text-rose-700 dark:text-rose-400">
                    <XCircle className="size-3.5" aria-hidden />
                    Ineligible
                  </span>
                  {c.screening.failures.map((f) => (
                    <Badge
                      key={f.key}
                      variant="outline"
                      className="border-rose-200 bg-rose-50 text-xs capitalize text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
                    >
                      {f.reason ?? f.key}
                    </Badge>
                  ))}
                </>
              )}
            </div>
          )}

          {/* Row 5: Source balance (transfers only) */}
          {showSource && c.sourceBalance && (
            <div
              className={cn(
                'flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs',
                c.sourceBalance.breaksSource
                  ? 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300',
              )}
            >
              <ArrowRightLeft className="size-3.5 shrink-0" aria-hidden />
              <span>
                <strong>{c.sourceBalance.detachmentName}</strong>:{' '}
                <span className="tabular-nums">
                  {c.sourceBalance.onDutyBefore}→{c.sourceBalance.onDutyAfter}
                </span>
                {c.sourceBalance.breaksSource ? (
                  <> &middot; drops below required</>
                ) : (
                  <> &middot; still surplus</>
                )}
              </span>
            </div>
          )}

          {/* Row 6: Source detachment (when no sourceBalance) */}
          {showSource && !c.sourceBalance && c.sourceDetachmentName && (
            <div className="text-xs text-muted-foreground">
              From: <strong>{c.sourceDetachmentName}</strong>
            </div>
          )}

          {/* Row 7: Action links */}
          <div className="flex flex-wrap gap-2 pt-0.5">
            {/* Button asChild renders AS the Link — one control, sized on the
                Button whose className reaches the rendered <a>. */}
            <Button asChild variant="ghost" size="sm" className={cn('h-6 gap-1 px-2 text-xs', TAP_MD)}>
              {/* tap-ok: asChild pair — the wrapping Button above is what's sized */}
              <Link href={`/dashboard/admin/human-resources/fit?employeeId=${c.guardId}`}>
                View fit detail
                <ExternalLink className="size-3" aria-hidden />
              </Link>
            </Button>
            {canEdit && (
              <Button asChild variant="ghost" size="sm" className={cn('h-6 gap-1 px-2 text-xs', TAP_MD)}>
                {/* tap-ok: asChild pair — the wrapping Button above is what's sized */}
                <Link
                  href={`/dashboard/admin/deployment/guard-movement?new=${c.guardId}&type=assignment_order`}
                >
                  File assignment order
                  <ArrowRightLeft className="size-3" aria-hidden />
                </Link>
              </Button>
            )}
          </div>
        </div>

        {/* Right: prominent fit score block — focal point */}
        <div className="flex shrink-0 flex-col items-center justify-start gap-0.5 pt-0.5 min-w-[44px]">
          <span
            className={cn(
              'text-2xl font-bold leading-none tabular-nums',
              fitScoreTone(c.fit.overall),
            )}
            aria-label={`Fit score: ${c.fit.overall}`}
          >
            {c.fit.overall}
          </span>
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Fit
          </span>
        </div>
      </div>
    </div>
  )
}
