'use client'
import { useState, useTransition } from 'react'
import { MapPin, Bus, ShieldCheck, Fingerprint, Clock, GraduationCap, Briefcase, Check, Loader2, MapPinned, RotateCcw, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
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

export function FitWeightsForm({ initial, canEdit }: { initial: FitWeights; canEdit: boolean }) {
  const [w, setW] = useState<FitWeights>(initial)
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null)
  const [geo, setGeo] = useState('')
  const [pending, start] = useTransition()
  const [geoPending, startGeo] = useTransition()

  const sum = ORDER.reduce((a, k) => a + w[k], 0)
  const pct = (k: FitFactorKey) => (sum > 0 ? Math.round((w[k] / sum) * 100) : 0)
  const dirty = ORDER.some((k) => w[k] !== initial[k])

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Factor weights</CardTitle>
          <CardDescription>
            Each slider sets how much a factor counts. Weights are normalized, so what matters is each factor&apos;s share of the total
            (shown on the right). A factor with no data for a given guard is dropped and the rest re-share automatically.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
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
                    disabled={!canEdit}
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
                onClick={() => start(async () => {
                  const r = await saveFitWeights(w)
                  setStatus('error' in r ? { ok: false, msg: r.error } : { ok: true, msg: 'Saved' })
                })}
              >
                {pending && <Loader2 className="size-4 animate-spin" aria-hidden />}
                {pending ? 'Saving…' : 'Save weights'}
              </Button>
              <Button className={TAP_MD} variant="ghost" disabled={pending || !dirty} onClick={() => { setW(initial); setStatus(null) }}>
                <RotateCcw className="size-4" aria-hidden /> Reset
              </Button>
              {status && (
                <span
                  role="status"
                  className={cn('flex items-center gap-1 text-sm', status.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive')}
                >
                  {status.ok && <Check className="size-4" aria-hidden />} {status.msg}
                </span>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {canEdit && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <MapPinned className="size-4 text-muted-foreground" aria-hidden /> Home-address geocoding
            </CardTitle>
            <CardDescription>
              The distance factor uses each guard&apos;s geocoded home location. Run this to geocode the full candidate pool
              (bench, hiring pipeline, on-duty, on-leave &amp; borrowed) that has an address but no coordinates yet — up to 150 per click.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                className={TAP_MD}
                variant="outline"
                disabled={geoPending}
                onClick={() => startGeo(async () => {
                  const r = await geocodeAssignablePool()
                  setGeo('error' in r ? r.error : `Geocoded ${r.succeeded} of ${r.processed}. ${r.remaining} remaining.`)
                })}
              >
                {geoPending && <Loader2 className="size-4 animate-spin" aria-hidden />}
                {geoPending ? 'Geocoding…' : 'Geocode candidate pool'}
              </Button>
              {geo && <span className="text-sm text-muted-foreground" role="status">{geo}</span>}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
