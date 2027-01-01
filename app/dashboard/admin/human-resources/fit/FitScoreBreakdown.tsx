'use client'
import { Fragment } from 'react'
import { MapPin, Bus, ShieldCheck, Fingerprint, Clock, Briefcase, GraduationCap, type LucideIcon } from 'lucide-react'
import type { FitResult, FitFactorKey } from '@/lib/fit/types'
import { cn } from '@/lib/utils'

const FACTOR_ICON: Record<FitFactorKey, LucideIcon> = {
  distance: MapPin,
  commute: Bus,
  discipline: ShieldCheck,
  attendance: Fingerprint,
  tenure: Clock,
  experience: Briefcase,
  training: GraduationCap,
}

// Color pairs with the numeric value + detail text (never color alone).
function barFill(v: number) {
  return v >= 70 ? 'bg-success-solid' : v >= 40 ? 'bg-warning-icon' : 'bg-destructive'
}
function valueText(v: number) {
  return v >= 70 ? 'text-success-fg' : v >= 40 ? 'text-warning-fg' : 'text-danger-fg'
}

export function FitScoreBreakdown({ fit, compact = false }: { fit: FitResult; compact?: boolean }) {
  return (
    <div className={cn('space-y-2', compact && 'space-y-1.5')}>
      {!compact && (
        <div className="flex items-end justify-between border-b pb-2">
          <div>
            <p className="text-sm font-medium">Fit score</p>
            <p className="text-xs text-muted-foreground">weighted over factors with data</p>
          </div>
          <span className={cn('text-2xl font-semibold tabular-nums', valueText(fit.overall))}>{fit.overall}</span>
        </div>
      )}
      {/* ONE shared grid so the bar column (1fr) is identical width on every
          row, AND value / detail are in their OWN columns so the numbers and
          the detail text each line up vertically (not right-justified as a
          block, which shifts the value left as the detail grows). */}
      <div className="grid grid-cols-[minmax(0,8.5rem)_minmax(3rem,1fr)_2rem_auto] items-center gap-x-2 gap-y-1.5 text-xs">
        {fit.subscores.map((s) => {
          const Icon = FACTOR_ICON[s.key]
          const noData = s.value == null
          return (
            <Fragment key={s.key}>
              <span className="flex min-w-0 items-center gap-1.5">
                <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 break-words font-medium">{s.label}</span>
                <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{Math.round(s.weight * 100)}%</span>
              </span>
              <div
                className="h-2 overflow-hidden rounded-full bg-muted"
                role="meter"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={noData ? undefined : s.value!}
                aria-label={`${s.label}: ${noData ? 'no data' : s.value}`}
              >
                {noData ? (
                  <div className="h-full w-full bg-[repeating-linear-gradient(45deg,transparent,transparent_3px,var(--color-border)_3px,var(--color-border)_6px)]" />
                ) : (
                  <div
                    className={cn('h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none', barFill(s.value!))}
                    style={{ width: `${Math.max(s.value!, 2)}%` }}
                  />
                )}
              </div>
              <span className={cn('text-right font-semibold tabular-nums', noData ? 'text-muted-foreground' : valueText(s.value!))}>
                {noData ? '—' : s.value}
              </span>
              <span className="min-w-0 break-words text-muted-foreground">{s.detail}</span>
            </Fragment>
          )
        })}
      </div>
    </div>
  )
}
