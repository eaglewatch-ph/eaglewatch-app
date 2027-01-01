'use client'
import { useState, useTransition } from 'react'
import { MapPin, Bus, ShieldCheck, Fingerprint, Clock, GraduationCap, Briefcase, Check, Loader2, MapPinned, RotateCcw, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import { Panel } from '@/components/ui/panel'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { FACTOR_LABELS } from '@/lib/fit/weights'
import type { FitWeights, FitFactorKey } from '@/lib/fit/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { saveFitWeights, geocodeAssignablePool } from './actions'

const ORDER: FitFactorKey[] = ['distance', 'commute', 'discipline', 'attendance', 'tenure', 'experience', 'training']
const FACTOR_ICON: Record<FitFactorKey, LucideIcon> = {
  distance: MapPin, commute: Bus, discipline: ShieldCheck, attendance: Fingerprint, tenure: Clock, experience: Briefcase, training: GraduationCap,
}
// distinct, accessible hues for the share bar + legend dots
const FACTOR_BAR: Record<FitFactorKey, string> = {
  distance: 'bg-sky-500', commute: 'bg-indigo-500', discipline: 'bg-violet-500', attendance: 'bg-amber-500', tenure: 'bg-emerald-500', experience: 'bg-cyan-500', training: 'bg-rose-500',
}

const differs = (a: FitWeights, b: FitWeights) => ORDER.some((k) => a[k] !== b[k])

/** `initial` = the saved weights, or null when this render could not read them. */
export function FitWeightsForm({ initial, canEdit }: { initial: FitWeights | null; canEdit: boolean }) {
  // A later re-read that is lost must not take the moved sliders with it: the last weights that were read stay the baseline.
  const [lastRead, setLastRead] = useState(initial)
  // null = no slider moved: the form follows the latest read.
  const [edited, setW] = useState<FitWeights | null>(null)
  if (initial && initial !== lastRead) {
    setLastRead(initial)
    // Sliders back on the old read are no change, and sliders equal to the new one are our own save come back: follow the read.
    if (edited && lastRead && (!differs(edited, lastRead) || !differs(edited, initial))) setW(null)
  }
  const saved = initial ?? lastRead
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null)
  const [geo, setGeo] = useState<{ ok: boolean; msg: string } | null>(null)
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  const [geoPending, startGeo] = useTransition()

  const lost = <LoadFailedAlert what="the saved weights" />
  const w = edited ?? saved
  // Never read at all: no sliders, or Save would write the built-in weights over the real ones.
  if (!saved || !w) return lost

  const sum = ORDER.reduce((a, k) => a + w[k], 0)
  const pct = (k: FitFactorKey) => (sum > 0 ? Math.round((w[k] / sum) * 100) : 0)
  const dirty = differs(w, saved)

  const save = () => start(async () => {
    setStatus(null)
    try {
      const r = await saveFitWeights(w)
      const owed = noteServerReached()
      setStatus('error' in r ? { ok: false, msg: r.error } : { ok: true, msg: 'Saved' })
      // A refused save revalidated nothing: run the re-read an earlier rejected call still owes.
      if (owed && 'error' in r) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'human-resources:fit-weights:save')
      setStatus({ ok: false, msg: actionFailureText(e, maybeDoneText('Save', 'saved')) })
      if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  })

  const findAddresses = () => startGeo(async () => {
    setGeo(null)
    try {
      const r = await geocodeAssignablePool()
      const owed = noteServerReached()
      if ('error' in r) setGeo({ ok: false, msg: r.error })
      else if (r.processed === 0) setGeo({ ok: true, msg: 'No home addresses left to look up.' })
      else setGeo({ ok: true, msg: `Found ${r.succeeded} of ${r.processed} home addresses.${r.remaining > 0 ? ` ${r.remaining} more not tried yet.` : ''}` })
      // The look-up never revalidates this page, so an owed re-read is still owed.
      if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'human-resources:fit-weights:find-addresses')
      setGeo({ ok: false, msg: actionFailureText(e, failedText('Address look-up')) })
      if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  })

  return (
    <div className="space-y-4">
      {!initial && lost}
      <Panel title="Factor weights">
        <div className="space-y-5">
          <p className="text-sm text-muted-foreground">
            Each slider sets how much a factor counts. What matters is each factor&apos;s share of the total (shown on the right).
            A factor with no data for a guard is left out, and the others share its part.
          </p>
          {/* stacked normalized-share preview */}
          <div>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label="Effective weight shares">
              {ORDER.map((k) => (
                <div key={k} className={cn('h-full transition-[width] duration-300 ease-out motion-reduce:transition-none', FACTOR_BAR[k])} style={{ width: `${pct(k)}%` }} />
              ))}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
              {ORDER.map((k) => (
                <span key={k} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className={cn('size-2 rounded-full', FACTOR_BAR[k])} aria-hidden />
                  {FACTOR_LABELS[k]} <span className="font-medium tabular-nums text-foreground">{pct(k)}%</span>
                </span>
              ))}
            </div>
          </div>

          <div className="space-y-4">
            {ORDER.map((k) => {
              const Icon = FACTOR_ICON[k]
              return (
                <div key={k} className="grid grid-cols-[8.5rem_1fr_3rem] items-center gap-4">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    {FACTOR_LABELS[k]}
                  </span>
                  <Slider
                    value={[Math.round(w[k] * 100)]}
                    min={0} max={100} step={1}
                    disabled={!canEdit || pending}
                    aria-label={`${FACTOR_LABELS[k]} weight`}
                    onValueChange={([v]) => { setW({ ...w, [k]: v / 100 }); setStatus(null) }}
                  />
                  <span className="text-right text-sm font-semibold tabular-nums">{pct(k)}%</span>
                </div>
              )
            })}
          </div>

          {canEdit && (
            <div className="flex flex-wrap items-center gap-2 border-t pt-4">
              <Button
                className={TAP_MD}
                disabled={pending || !dirty}
                onClick={save}
              >
                {pending && <Loader2 className="size-4 animate-spin" aria-hidden />}
                {pending ? 'Saving…' : 'Save weights'}
              </Button>
              <Button className={TAP_MD} variant="ghost" disabled={pending || !dirty} onClick={() => { setW(null); setStatus(null) }}>
                <RotateCcw className="size-4" aria-hidden /> Reset
              </Button>
              {status && (
                <span
                  role={status.ok ? 'status' : 'alert'}
                  className={cn('flex min-w-0 items-center gap-1 break-words text-sm', status.ok ? 'text-success-fg' : 'text-danger-fg')}
                >
                  {status.ok && <Check className="size-4" aria-hidden />}{status.msg}
                </span>
              )}
            </div>
          )}
        </div>
      </Panel>

      {canEdit && (
        <Panel title={<span className="flex items-center gap-2"><MapPinned className="size-4 text-muted-foreground" aria-hidden /> Home addresses on the map</span>}>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Distance is measured from each guard&apos;s home on the map. This looks up guards (on the bench, being hired, on duty,
              on leave or borrowed) who have an address with a city but are not on the map yet, up to 150 at a time.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                className={TAP_MD}
                variant="outline"
                disabled={geoPending}
                onClick={findAddresses}
              >
                {geoPending && <Loader2 className="size-4 animate-spin" aria-hidden />}
                {geoPending ? 'Looking up…' : 'Find home addresses'}
              </Button>
              {geo && (
                <span role={geo.ok ? 'status' : 'alert'} className={cn('min-w-0 break-words text-sm', geo.ok ? 'text-muted-foreground' : 'text-danger-fg')}>
                  {geo.msg}
                </span>
              )}
            </div>
          </div>
        </Panel>
      )}
    </div>
  )
}
