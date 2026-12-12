'use client'

import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react'
import { toast } from 'sonner'
import { Info, TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { AwolSettings } from '@/lib/awol/settings'
import { saveAwolSettings } from './actions'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

/** One settings group: a Panel around a real <fieldset>, so the legend still names the group for screen readers and a
 *  view-only admin's `disabled` switches off every field inside it. */
function Group({ legend, disabled, children }: { legend: string; disabled: boolean; children: ReactNode }) {
  return (
    <Panel as="div">
      <fieldset disabled={disabled} className="min-w-0 space-y-3 border-0 p-0">
        <legend className="mb-3 p-0 text-base font-semibold">{legend}</legend>
        {children}
      </fieldset>
    </Panel>
  )
}

export function SettingsForm({ initial, canEdit }: { initial: AwolSettings; canEdit: boolean }) {
  const [form, setForm] = useState(initial)
  // Follow the server only when it changed or this form's own uncertain save asked for a re-read. A background refresh (the heartbeat's silent one) re-sends
  // `initial` as a new object with the same values and must keep the unsaved edits; state seeded once would keep them after the recovery re-read too.
  const seen = useRef(JSON.stringify(initial))
  const rereadOwed = useRef(false)
  useEffect(() => {
    const next = JSON.stringify(initial)
    if (next !== seen.current || rereadOwed.current) setForm(initial)
    seen.current = next
    rereadOwed.current = false
  }, [initial])
  const [isPending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  function update(key: keyof AwolSettings, value: string | number | boolean) {
    setForm(f => ({ ...f, [key]: value }))
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!canEdit) return
    startTransition(async () => {
      try {
        const r = await saveAwolSettings(form)
        // A returned result proves the server was reached; a success already revalidated the page, a returned error wrote nothing.
        const owed = noteServerReached()
        if (r.ok) toast.success('Settings saved.')
        else { toast.error(r.error); if (owed) await safeRefresh() }
      } catch (err) {
        // A lost response leaves the save outcome unknown (the upsert may have committed): re-read once so the form shows what is stored.
        addBreadcrumbLazy('action.rejected', 'awol-settings:save')
        toast.error(actionFailureText(err, 'Couldn\'t confirm the save — check your connection, then look at the values shown before saving again.'))
        if (!isSignedOutRejection(err)) {
          // Owed once a refresh is actually issued (now, or later through the helper's Retry / online retry), not when the first attempt returns.
          await safeRefresh({ onRefreshed: () => { rereadOwed.current = true } })
        }
      }
    })
  }

  return (
    <form onSubmit={handleSubmit} className="max-w-2xl space-y-4">
      {!canEdit && (
        <Alert className="flex flex-wrap items-center gap-3 border-info-fg/30 bg-info-bg text-info-fg">
          <Info aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-info-fg">
            You can view these settings; only Deployment editors can change them.
          </AlertDescription>
        </Alert>
      )}

      <Group legend="Deployment Officer" disabled={!canEdit}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="do-name">Name</Label>
            <Input id="do-name" className={TAP_MD} value={form.deploymentOfficerName}
              onChange={e => update('deploymentOfficerName', e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="do-title">Title</Label>
            <Input id="do-title" className={TAP_MD} value={form.deploymentOfficerTitle}
              onChange={e => update('deploymentOfficerTitle', e.target.value)} />
          </div>
        </div>
      </Group>

      <Group legend="Deployment Manager" disabled={!canEdit}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="dm-name">Name</Label>
            <Input id="dm-name" className={TAP_MD} value={form.deploymentManagerName}
              onChange={e => update('deploymentManagerName', e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="dm-title">Title</Label>
            <Input id="dm-title" className={TAP_MD} value={form.deploymentManagerTitle}
              onChange={e => update('deploymentManagerTitle', e.target.value)} />
          </div>
        </div>
      </Group>

      <Group legend="HR Manager" disabled={!canEdit}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="hr-name">Name</Label>
            <Input id="hr-name" className={TAP_MD} value={form.hrManagerName}
              onChange={e => update('hrManagerName', e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-title">Title</Label>
            <Input id="hr-title" className={TAP_MD} value={form.hrManagerTitle}
              onChange={e => update('hrManagerTitle', e.target.value)} />
          </div>
        </div>
      </Group>

      <Group legend="Post Office / Company" disabled={!canEdit}>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="tin">Company TIN</Label>
            <Input id="tin" className={TAP_MD} value={form.companyTin}
              onChange={e => update('companyTin', e.target.value)}
              placeholder="e.g. 000-000-000-000" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="po-addr">Post office the letters are addressed to</Label>
            <Input id="po-addr" className={TAP_MD} value={form.postOfficeAddressee}
              onChange={e => update('postOfficeAddressee', e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="postage">Postage Rate (&#8369;)</Label>
            <Input id="postage" type="number" min={0} step={0.01} className={TAP_MD}
              value={(form.postageRateCents / 100).toFixed(2)}
              onChange={e => update('postageRateCents', Math.round(parseFloat(e.target.value) * 100))} />
          </div>
        </div>
      </Group>

      <Group legend="Signed DMC before confirming" disabled={!canEdit}>
        <p className="text-xs text-muted-foreground">
          Controls whether a signed DMC is required before an AWOL case can be confirmed.
        </p>
        <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm')}>
          {/* tap-ok: native radio — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input
            type="radio"
            name="dmcGatePolicy"
            checked={form.dmcGatePolicy === 'strict'}
            onChange={() => update('dmcGatePolicy', 'strict')}
            className="mt-0.5"
          />
          <span><span className="font-medium">Block confirming until the DMC is signed (default)</span> — cases with an unsigned DMC cannot be confirmed.</span>
        </label>
        <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm')}>
          {/* tap-ok: native radio — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input
            type="radio"
            name="dmcGatePolicy"
            checked={form.dmcGatePolicy === 'warn_only'}
            onChange={() => update('dmcGatePolicy', 'warn_only')}
            className="mt-0.5"
          />
          <span><span className="font-medium">Warn, but allow confirming</span> — cases with an unsigned DMC can be confirmed after an explicit warning; the missing periods are recorded on every confirm.</span>
        </label>
        {form.dmcGatePolicy === 'warn_only' && (
          <Alert className="flex items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
            <TriangleAlert aria-hidden="true" />
            <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
              Confirming without a signed DMC is allowed while this is on. The Review tab shows a banner.
            </AlertDescription>
          </Alert>
        )}
      </Group>

      <Group legend="Weekly batch reminder" disabled={!canEdit}>
        <p className="text-xs text-muted-foreground">
          Reminds deployment admins from the start day until Friday while guards are
          due a notice and the weekly batch isn&apos;t approved. Escalates as the
          Friday mailing deadline approaches.
        </p>
        <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
          {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input
            type="checkbox"
            checked={form.batchReminderEnabled}
            onChange={e => update('batchReminderEnabled', e.target.checked)}
          />
          <span>Send the reminder</span>
        </label>
        <div className="space-y-1">
          <Label htmlFor="reminder-start-day">Start day</Label>
          <select
            id="reminder-start-day"
            className={cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-card px-3 text-base md:text-sm disabled:cursor-not-allowed disabled:opacity-50')}
            value={form.batchReminderStartDay}
            disabled={!canEdit || !form.batchReminderEnabled}
            onChange={e => update('batchReminderStartDay', Number(e.target.value))}
          >
            <option value={1}>Monday</option>
            <option value={2}>Tuesday</option>
            <option value={3}>Wednesday (default)</option>
            <option value={4}>Thursday</option>
            <option value={5}>Friday</option>
          </select>
        </div>
      </Group>

      <Group legend="Returned letters" disabled={!canEdit}>
        <p className="text-xs text-muted-foreground">
          Aging thresholds for the returned-letters follow-up queue, and how long a mailed
          letter can sit with no delivery outcome before it is flagged.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <Label htmlFor="returned-amber-days">Mark returned letters as due after (days)</Label>
            <Input id="returned-amber-days" type="number" min={1} max={120} className={TAP_MD}
              value={form.returnedAmberDays}
              onChange={e => update('returnedAmberDays', Number(e.target.value))} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="returned-red-days">Mark returned letters as overdue after (days)</Label>
            <Input id="returned-red-days" type="number" min={1} max={120} className={TAP_MD}
              value={form.returnedRedDays}
              onChange={e => update('returnedRedDays', Number(e.target.value))} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="mailed-stale-days">Flag letters with no result after (days)</Label>
            <Input id="mailed-stale-days" type="number" min={1} max={120} className={TAP_MD}
              value={form.mailedStaleDays}
              onChange={e => update('mailedStaleDays', Number(e.target.value))} />
          </div>
        </div>
      </Group>

      {canEdit && (
        <Button type="submit" className={TAP_MD} disabled={isPending}>
          {isPending ? 'Saving…' : 'Save Settings'}
        </Button>
      )}
    </form>
  )
}
