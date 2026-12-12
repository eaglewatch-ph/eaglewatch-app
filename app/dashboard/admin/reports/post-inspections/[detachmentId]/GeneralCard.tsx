'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import type { InspectionConfig } from '@/lib/post-inspections/types'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { useServerDrafts } from '@/lib/ui/use-server-drafts'
import { updateInspectionConfig } from '../actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

// The five inputs are drafts over the server's row, reconciled per field when a refresh brings a new row
// (useServerDrafts): a field the user has not touched follows the server, an edited one keeps its draft, and
// a stale-token conflict re-seeds every field so a retry cannot silently overwrite the other admin's change
// with the old seeds. No remount, so saving one section never drops the other section's unsaved edits.
export default function GeneralCard({ config, canEdit }: { config: InspectionConfig; canEdit: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const { draft, setField, armReseed } = useServerDrafts({
    target: String(config.target_pct),
    distM: String(config.distance_threshold_m),
    bfCount: String(config.backfill_min_count),
    bfWindow: String(config.backfill_window_min),
    bfNearEnd: String(config.backfill_near_end_min),
  }, config.updated_at)
  const { target, distM, bfCount, bfWindow, bfNearEnd } = draft
  const setTarget = (v: string) => setField('target', v)
  const setDistM = (v: string) => setField('distM', v)
  const setBfCount = (v: string) => setField('bfCount', v)
  const setBfWindow = (v: string) => setField('bfWindow', v)
  const setBfNearEnd = (v: string) => setField('bfNearEnd', v)

  const run = (patch: {
    enabled?: boolean
    target_pct?: number
    distance_threshold_m?: number
    backfill_min_count?: number
    backfill_window_min?: number
    backfill_near_end_min?: number
  }) =>
    // updateInspectionConfig no longer revalidatePath: this handler is the one repaint. One guarded
    // UPDATE, so a returned error wrote nothing, except the stale-token conflict: config.updated_at
    // is stale and every retry fails until a repaint. A rejection may follow a committed write.
    startTransition(async () => {
      let repaint = false
      try {
        const res = await updateInspectionConfig(config.id, patch, config.updated_at)
        // The server answered: a connection-lost toast the user followed is stale. A returned error revalidated nothing, so a refresh owed by an
        // earlier rejected save (it may have committed) is repainted now; an ok result repaints below (bare, after a result).
        const refreshOwed = noteServerReached()
        if (res?.error) {
          toast.error(res.error)
          if (res.stale === true) armReseed()
          if (res.stale === true || refreshOwed) repaint = true
          return
        }
        repaint = true
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'post-inspections:config-update')
        toast.error(actionFailureText(e, 'Update failed — check your connection and try again. The setting may already be saved.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Awaited inside the open transition: `pending` is the only input lock, and the reseed would overwrite edits typed before the refresh lands (h34).
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition })
      }
    })

  const detectorsDirty =
    Number(distM) !== config.distance_threshold_m
    || Number(bfCount) !== config.backfill_min_count
    || Number(bfWindow) !== config.backfill_window_min
    || Number(bfNearEnd) !== config.backfill_near_end_min

  function saveDetectors() {
    const d = Number(distM), c = Number(bfCount), w = Number(bfWindow), e = Number(bfNearEnd)
    for (const [n, min, max, label] of [
      [d, 1, 100000, 'Distance threshold (m)'], [c, 1, 100, 'Bunched-check count'],
      [w, 1, 720, 'Bunched-check window (min)'], [e, 1, 720, 'Near-shift-end window (min)'],
    ] as const) {
      if (!Number.isInteger(n) || n < min || n > max) { toast.error(`${label} must be a whole number between ${min} and ${max}.`); return }
    }
    run({ distance_threshold_m: d, backfill_min_count: c, backfill_window_min: w, backfill_near_end_min: e })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">General</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            {/* No TAP_MD on this label: the row is already ~52px tall (title +
                two-line description), so the switch's 44px slop fits inside it
                without overhanging a neighbour, and growing the label would
                only push the description away from its title. */}
            <Label htmlFor="pi-enabled">Inspections enabled</Label>
            <p className="text-xs text-muted-foreground">
              Supervisors can only file when enabled. Make sure the DAR Post Pool has the
              guard posts and supervisory posts first (DAR is the schedule).
            </p>
          </div>
          <Switch
            id="pi-enabled"
            className={TAP_SLOP_FIXED_MD}
            checked={config.enabled}
            disabled={!canEdit || pending}
            onCheckedChange={(v) => run({ enabled: v })}
          />
        </div>
        <div className="flex items-end gap-2">
          <div>
            <Label htmlFor="pi-target">Compliance target %</Label>
            <Input
              id="pi-target"
              type="number"
              min={1}
              max={100}
              className={cn('w-24', TAP_MD)}
              value={target}
              disabled={!canEdit || pending}
              onChange={(e) => setTarget(e.target.value)}
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            className={TAP_MD}
            disabled={!canEdit || pending || Number(target) === config.target_pct}
            onClick={() => {
              const n = Number(target)
              if (!Number.isInteger(n) || n < 1 || n > 100) {
                toast.error('Target must be between 1 and 100.')
                return
              }
              run({ target_pct: n })
            }}
          >
            Save
          </Button>
        </div>

        <div className="border-t pt-4">
          <Label>Findings detectors</Label>
          <p className="mb-3 text-xs text-muted-foreground">
            Tune when a submission raises a finding. Distance flags a filing far from the site;
            the &ldquo;bunched checks&rdquo; rule flags a burst of inspections filed close together
            near the shift&apos;s end. Defaults: 200&nbsp;m, 5 checks within 20&nbsp;min, within 45&nbsp;min of shift end.
          </p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div>
              <Label htmlFor="pi-dist" className="text-xs">Distance (m)</Label>
              <Input id="pi-dist" type="number" min={1} inputMode="numeric" className={cn('h-9', TAP_MD)}
                value={distM} disabled={!canEdit || pending} onChange={(e) => setDistM(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="pi-bfc" className="text-xs">Bunched count</Label>
              <Input id="pi-bfc" type="number" min={1} inputMode="numeric" className={cn('h-9', TAP_MD)}
                value={bfCount} disabled={!canEdit || pending} onChange={(e) => setBfCount(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="pi-bfw" className="text-xs">Within (min)</Label>
              <Input id="pi-bfw" type="number" min={1} inputMode="numeric" className={cn('h-9', TAP_MD)}
                value={bfWindow} disabled={!canEdit || pending} onChange={(e) => setBfWindow(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="pi-bfe" className="text-xs">Near end (min)</Label>
              <Input id="pi-bfe" type="number" min={1} inputMode="numeric" className={cn('h-9', TAP_MD)}
                value={bfNearEnd} disabled={!canEdit || pending} onChange={(e) => setBfNearEnd(e.target.value)} />
            </div>
          </div>
          <Button variant="outline" size="sm" className={cn('mt-3', TAP_MD)}
            disabled={!canEdit || pending || !detectorsDirty} onClick={saveDetectors}>
            Save detectors
          </Button>
          <p className="mt-2 text-xs text-muted-foreground">
            Changes apply to new submissions; use <span className="font-medium">Re-scan findings</span> on the
            Findings tab to re-evaluate past submissions with the new thresholds.
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
