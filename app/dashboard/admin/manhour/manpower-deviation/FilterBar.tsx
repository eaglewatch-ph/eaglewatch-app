// app/dashboard/admin/manhour/manpower-deviation/FilterBar.tsx
//
// Page-wide filter bar for Manpower Deviation. Mirrors the inspection
// page pattern: period preset chips (1d / 7d / 14d / 30d) + custom
// from/to date inputs + detachment dropdown + SA dropdown (admin only).
// Lives above every gapType branch (?type=all / extensions / undertime
// / unmanned / manhours) so users can re-scope the whole page from one
// surface. URL params drive everything — no client state for filters.

'use client'

import { useUrlParams } from '@/lib/use-url-params'
import { useTransition, useState, useEffect } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { recalcDeviations } from './duty-gaps-actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addDaysPHT } from '@/lib/datetime/pht'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type DetachmentOption = { id: string; name: string; clientId?: string; client?: string }
export type SupervisorOption = { id: string; name: string; employeeType: 'sa' | 'supervisor' }



type PresetKey = 'all' | '1d' | '7d' | '14d' | '30d' | 'custom'
// 'all' = no filter (clears ?from + ?to). 'custom' is implicit when the
// from/to don't match any preset; not rendered as a chip.
const PRESETS: { key: PresetKey; label: string; days: number | null }[] = [
  { key: 'all', label: 'All', days: null },
  { key: '1d',  label: '1d',  days: 1 },
  { key: '7d',  label: '7d',  days: 7 },
  { key: '14d', label: '14d', days: 14 },
  { key: '30d', label: '30d', days: 30 },
]

// `today` is server-computed (todayPHT()) and threaded down — reading
// Date.now() here during render (both for the preset hrefs and for deciding
// which chip is "active") could disagree between the SSR pass and the
// device clock and fail hydration (#418). Noon-UTC anchored so the day
// boundary is stable regardless of host timezone.
function daysAgoISO(today: string, days: number): string {
  return addDaysPHT(today, -(days - 1))
}

/** Reverse-derive which preset (if any) the current from/to maps to. */
function presetForRange(from: string | null, to: string | null, today: string): PresetKey {
  // No period filter → 'all' preset is active.
  if (!from && !to) return 'all'
  if (!from || !to) return 'custom'
  if (to !== today) return 'custom'
  for (const p of PRESETS) {
    if (!p.days) continue
    if (from === daysAgoISO(today, p.days)) return p.key
  }
  return 'custom'
}

type Props = {
  /** Detachments the current user can see (already role-scoped server-side). */
  detachmentOptions: DetachmentOption[]
  /** Supervisor/SA options for the dropdown. Empty / hidden for non-admin. */
  saOptions?: SupervisorOption[]
  /** Show the SA dropdown — admin only. NOTE this is the LOOSE flag
   *  (supervisor OR admin); it must not gate the Recalculate button. */
  isAdmin?: boolean
  /** May the viewer run recalcDeviations? Computed server-side in page.tsx as
   *  `isAdminTier && canEdit` — recalcDeviations is admin-tier by its own
   *  role check AND carries requireSectionEdit('manhour'), so both legs are
   *  needed. Gating this on `isAdmin` showed supervisors a button the server
   *  rejects with "Admin role required." Defaults to false so a missing prop
   *  fails closed. */
  canRecalc?: boolean
  /** Current detachment filter from URL, or null. */
  currentDetachment: string | null
  /** Current SA filter from URL, or null. */
  currentSa?: string | null
  /** Current period (yyyy-mm-dd strings) — null when filter not yet applied. */
  currentFrom: string | null
  currentTo: string | null
  /** Server-computed PHT calendar date (todayPHT()) — the preset chips'
   *  hrefs and which chip reads as "active" must not derive "today" from the
   *  device clock during render (#418). */
  today: string
}

export default function FilterBar({
  detachmentOptions,
  saOptions = [],
  isAdmin = false,
  canRecalc = false,
  currentDetachment,
  currentSa,
  currentFrom,
  currentTo,
  today,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const { writeParams } = useUrlParams()
  // isPending dims the bar + shows a spinner while the RSC re-fetches
  // following any filter change. Without this, period-chip clicks looked
  // unresponsive because the server query for the new range takes 200-500ms.
  const [isPending, startTransition] = useTransition()
  const [fromInput, setFromInput] = useState(currentFrom ?? '')
  const [toInput,   setToInput]   = useState(currentTo   ?? '')
  const [recalcOpen, setRecalcOpen] = useState(false)
  const [recalcSubmitting, setRecalcSubmitting] = useState(false)
  // Busy from the Recalculate confirm click: recalcSubmitting covers the action phase, isPending the safe refresh that follows. runRecalc starts
  // the refresh transition before it clears recalcSubmitting (same batch), so the bar never un-dims between the two.
  const showPending = isPending || recalcSubmitting

  // Keep local inputs in sync if the parent re-renders with a new URL state
  // (e.g. user clicks a preset chip while the inputs are focused).
  useEffect(() => { setFromInput(currentFrom ?? '') }, [currentFrom])
  useEffect(() => { setToInput(currentTo   ?? '') }, [currentTo])

  const activePreset = presetForRange(currentFrom, currentTo, today)

  function pushUrl(mut: (sp: URLSearchParams) => void) {
    startTransition(() => {
      writeParams((next) => {
        mut(next)
        // Reset pagination on any filter change so the user lands on page 1.
        for (const k of ['pending', 'approved', 'denied', 'audited_approved', 'urgent_page']) {
          next.delete(k)
        }
      })
    })
  }

  function applyPreset(p: typeof PRESETS[number]) {
    pushUrl((sp) => {
      // 'All' clears the period filter entirely (days === null).
      if (p.days == null) {
        sp.delete('from')
        sp.delete('to')
        return
      }
      sp.set('from', daysAgoISO(today, p.days))
      sp.set('to',   today)
    })
  }

  function commitFrom() {
    if (fromInput === (currentFrom ?? '')) return
    pushUrl((sp) => { fromInput ? sp.set('from', fromInput) : sp.delete('from') })
  }
  function commitTo() {
    if (toInput === (currentTo ?? '')) return
    pushUrl((sp) => { toInput ? sp.set('to', toInput) : sp.delete('to') })
  }

  function clearAll() {
    pushUrl((sp) => {
      for (const k of ['from', 'to', 'detachment', 'sa']) sp.delete(k)
    })
  }

  const hasAnyFilter = !!(currentFrom || currentTo || currentDetachment || currentSa)

  const recalcEligible = canRecalc && !!currentDetachment && !!currentFrom && !!currentTo
  const currentDetachmentName = currentDetachment
    ? detachmentOptions.find((d) => d.id === currentDetachment)?.name ?? null
    : null

  // The repaint runs in the bar's transition AND hands that transition to the hook (safe-refresh.ts: `startTransition` option), so isPending spans
  // the probe and the refreshed rows landing. Started before runRecalc clears recalcSubmitting (same batch): the bar never un-dims in between.
  function repaint() {
    startTransition(async () => { await safeRefresh({ startTransition }) })
  }

  async function runRecalc() {
    if (!currentDetachment || !currentFrom || !currentTo) return
    setRecalcSubmitting(true)
    try {
      const result = await recalcDeviations(currentDetachment, currentFrom, currentTo)
      // The server answered; recalcDeviations revalidates nothing, so ok repaints below (probed) and a returned error runs a refresh an earlier
      // rejected call left owed.
      const refreshOwed = noteServerReached()
      if (result.error) {
        toast.error(result.error)
        if (refreshOwed) repaint()
        return
      }
      const c = result.counts ?? { dtr: 0, ext: 0, und: 0 }
      toast.success(
        `Updated ${c.dtr} DTR row${c.dtr === 1 ? '' : 's'}, ${c.ext} extension${c.ext === 1 ? '' : 's'}, ${c.und} undertime row${c.und === 1 ? '' : 's'}.`,
      )
      setRecalcOpen(false)
      // Refresh server data so subtitles / status pills reflect the new snapshots.
      // The write above is OUTSIDE any transition (h21); only this repaint runs in the bar's transition, so the dim + spinner last through the
      // probe AND the refreshed render rather than clearing as soon as router.refresh() has been issued.
      repaint()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'manpower-deviation:recalc')
      // Rejected (network drop, deploy): some snapshots may already be updated, so fixed text and one probed repaint.
      toast.error(actionFailureText(e, maybeDoneText('Recalculate', 'applied')))
      // The bar stays dimmed through the recovery refresh too (a signed-out rejection refreshes nothing and un-dims at once).
      if (!isSignedOutRejection(e)) repaint()
    } finally {
      setRecalcSubmitting(false)
    }
  }

  return (
    <div
      aria-busy={showPending}
      className={`rounded-lg border bg-card px-4 py-3 shadow-sm transition-opacity ${showPending ? 'opacity-60' : ''}`}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        {/* Period chips */}
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-foreground inline-flex items-center gap-1.5">
            Period:
            {showPending && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-label="Loading" />}
          </span>
          <div className="flex flex-wrap gap-1">
            {PRESETS.map((p) => (
              <Button
                key={p.key}
                type="button"
                size="sm"
                variant={activePreset === p.key ? 'default' : 'outline'}
                onClick={() => applyPreset(p)}
                disabled={isPending && activePreset !== p.key}
                className={cn('min-w-12', TAP_MD)}
              >
                {p.label}
              </Button>
            ))}
          </div>
        </div>

        {/* Custom date inputs */}
        <div className="flex items-center gap-2">
          <input
            type="date"
            value={fromInput}
            onChange={(e) => setFromInput(e.target.value)}
            onBlur={commitFrom}
            aria-label="From date"
            className={cn('h-8 rounded-md border border-input bg-background px-2 text-base md:text-sm shadow-xs focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:border-ring outline-none', TAP_MD)}
          />
          <span className="text-muted-foreground" aria-hidden="true">–</span>
          <input
            type="date"
            value={toInput}
            onChange={(e) => setToInput(e.target.value)}
            onBlur={commitTo}
            aria-label="To date"
            className={cn('h-8 rounded-md border border-input bg-background px-2 text-base md:text-sm shadow-xs focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:border-ring outline-none', TAP_MD)}
          />
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* Detachment dropdown */}
        <Select
          value={currentDetachment ?? '__all__'}
          onValueChange={(v) => pushUrl((sp) => {
            if (v === '__all__') sp.delete('detachment')
            else sp.set('detachment', v)
          })}
        >
          <SelectTrigger size="sm" className={cn(TAP_MD, 'w-full sm:w-64')}>
            <SelectValue placeholder="All Detachments" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__all__">All Detachments</SelectItem>
            {detachmentOptions.map((d) => (
              <SelectItem key={d.id} value={d.id}>
                {d.client ? `${d.client} · ` : ''}{d.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* SA dropdown — admin only */}
        {isAdmin && saOptions.length > 0 && (
          <Select
            value={currentSa ?? '__all__'}
            onValueChange={(v) => pushUrl((sp) => {
              if (v === '__all__') sp.delete('sa')
              else sp.set('sa', v)
            })}
          >
            <SelectTrigger size="sm" className={cn(TAP_MD, 'w-full sm:w-56')}>
              <SelectValue placeholder="All Supervisors" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All Supervisors</SelectItem>
              {saOptions.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.name}
                  <span className="ml-1 text-xs text-muted-foreground">
                    · {s.employeeType === 'sa' ? 'SA' : 'Supervisor'}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {recalcEligible && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setRecalcOpen(true)}
            className={cn(hasAnyFilter ? 'ml-auto' : '', TAP_MD)}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            Recalculate deviations
          </Button>
        )}

        {hasAnyFilter && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={clearAll}
            className={cn(recalcEligible ? '' : 'ml-auto', TAP_MD)}
          >
            Clear filters
          </Button>
        )}
      </div>

      {recalcEligible && (
        <AlertDialog open={recalcOpen} onOpenChange={(o) => !recalcSubmitting && setRecalcOpen(o)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Recalculate deviations?</AlertDialogTitle>
              <AlertDialogDescription>
                Refreshes the prescribed / extension / undertime snapshots for{' '}
                <span className="font-medium">{currentDetachmentName ?? 'this detachment'}</span>{' '}
                between <span className="font-medium">{currentFrom}</span> and{' '}
                <span className="font-medium">{currentTo}</span> against the current IDOF.
                Useful after correcting an IDOF entry whose original sound-offs already created
                deviation rows. It also re-counts DAR hours after an IDOF change, except in closed
                pay periods and on hand-edited records.
                <br />
                <br />
                <span className="text-xs">
                  Updates existing rows only — no sound-offs or user-submitted forms are
                  modified. Action is logged to the audit trail.
                </span>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={recalcSubmitting} className={TAP_MD}>Cancel</AlertDialogCancel>
              <Button type="button" onClick={runRecalc} disabled={recalcSubmitting} className={TAP_MD}>
                {recalcSubmitting ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    Recalculating…
                  </>
                ) : (
                  'Recalculate'
                )}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  )
}
