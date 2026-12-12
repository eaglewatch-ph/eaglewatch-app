'use client'
import { useState, useTransition } from 'react'
import { Panel } from '@/components/ui/panel'
import { Switch } from '@/components/ui/switch'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { setEmailPaused, sendAllTestEmails } from './actions'
import type { PauseWindow } from '@/lib/notifications/email-pause'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

const WINDOWS: { value: Exclude<PauseWindow, object>; label: string }[] = [
  { value: 'indefinite', label: 'Until I turn it back on' },
  { value: '1h', label: 'For 1 hour' },
  { value: '4h', label: 'For 4 hours' },
  { value: '24h', label: 'For 24 hours' },
]

export function MasterPauseCard({ paused, until, canEdit = true }: { paused: boolean; until: string | null; canEdit?: boolean }) {
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pauseWindow, setPauseWindow] = useState<Exclude<PauseWindow, object>>('indefinite')
  const [batchMsg, setBatchMsg] = useState<string | null>(null)
  const [batchPending, startBatch] = useTransition()
  const [batchConfirm, setBatchConfirm] = useState(false)
  function runBatch() {
    setBatchMsg(null)
    startBatch(async () => {
      const r = await sendAllTestEmails()
      setBatchMsg(r.error ? r.error
        : `Sent ${r.sentCount} test email${r.sentCount === 1 ? '' : 's'} to your inbox${r.failures?.length ? ` (${r.failures.length} failed)` : ''}.`)
    })
  }

  const untilLabel = until
    ? formatPhtDateTime(new Date(until), 'medium')
    : null

  function submit(next: boolean, win?: PauseWindow) {
    setErr(null)
    start(async () => {
      const r = await setEmailPaused({ paused: next, window: win })
      if (r?.error) setErr(r.error)
    })
  }

  return (
    <Panel
      title="Pause all outbound emails"
      className={cn('mb-4', paused && 'bg-warning-bg')}
      actions={
        /* The row is a <label> so the "Paused / Active" word forwards the tap
            too; it also gives the switch a 44px-tall row to centre its slop in. */
        <label className={cn(TAP_MD, 'flex items-center gap-2')}>
          <span className="text-sm text-muted-foreground">{paused ? 'Paused' : 'Active'}</span>
          <Switch
            className={TAP_SLOP_FIXED_MD}
            checked={paused}
            disabled={pending || !canEdit}
            onCheckedChange={(next) => { if (next) setConfirmOpen(true); else submit(false) }}
            aria-label="Pause all outbound emails"
          />
        </label>
      }
    >
      <div className="min-w-0">
        <p className="max-w-prose text-sm text-muted-foreground">
          Stops <strong>every</strong> automated email agency-wide — including Critical Incident
          emails to clients and required notices. In-app alerts keep working.
        </p>
        {paused && (
          <p className="mt-1 text-sm font-medium text-warning-fg" suppressHydrationWarning>
            Paused{untilLabel ? ` until ${untilLabel}` : ' until you turn it back on'}.
          </p>
        )}
        {err && <p className="mt-1 text-sm text-danger-fg">{err}</p>}
        {!canEdit && (
          <p className="mt-1 text-sm text-muted-foreground">
            Only the Owner or a Department Manager can change this.
          </p>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => setBatchConfirm(true)} disabled={batchPending || !canEdit}
          className={cn(TAP_MD, 'inline-flex items-center text-sm text-link underline underline-offset-2 disabled:opacity-50')}>
          {batchPending ? 'Sending…' : 'Send a test of every enabled type to me'}
        </button>
        {batchMsg && <span className="text-sm text-muted-foreground">{batchMsg}</span>}
      </div>

      <AlertDialog open={batchConfirm} onOpenChange={(o) => { if (!batchPending) setBatchConfirm(o) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>Send a test of every enabled email type?</AlertDialogTitle>
            <AlertDialogDescription>
              This sends one sample email per enabled type (around a dozen) to your own inbox. It does not affect anyone else.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className={TAP_MD} disabled={batchPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction className={TAP_MD} disabled={batchPending}
              onClick={(e) => { e.preventDefault(); setBatchConfirm(false); runBatch() }}>
              Send tests
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmOpen} onOpenChange={(o) => { if (!pending) setConfirmOpen(o) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Pause all outbound emails?</AlertDialogTitle>
            <AlertDialogDescription>
              This stops ALL outbound emails — including Critical Incident emails to clients and
              mandatory notices. In-app alerts keep working. You can resume any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <fieldset className="space-y-1 py-1">
            <legend className="text-sm font-medium mb-1">Pause duration</legend>
            {WINDOWS.map((w) => (
              <label key={w.value} className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
                {/* tap-ok: the wrapping <label> is the 44px target; an <input> is replaced and generates no ::before */}
                <input type="radio" name="pause-window" checked={pauseWindow === w.value}
                  onChange={() => setPauseWindow(w.value)} />
                {w.label}
              </label>
            ))}
          </fieldset>
          <AlertDialogFooter>
            <AlertDialogCancel className={TAP_MD} disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction className={TAP_MD} variant="destructive" disabled={pending}
              onClick={(e) => { e.preventDefault(); setConfirmOpen(false); submit(true, pauseWindow) }}>
              Pause all emails
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Panel>
  )
}
