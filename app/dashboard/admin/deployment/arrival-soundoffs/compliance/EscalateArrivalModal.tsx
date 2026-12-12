// app/dashboard/admin/deployment/arrival-soundoffs/compliance/EscalateArrivalModal.tsx
'use client'
import { useEffect, useRef, useState } from 'react'
import { noteServerReached, useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { buildChronicNarrative } from '@/lib/deployment-soundoff/escalate-to-ias'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { escalateArrivalChronic, type EscalateArrivalResult } from '../escalate-actions'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type EscalateTarget = {
  guardId: string
  guardName: string
  detachmentId: string
  detachmentName: string | null
  windowDays: number
  missed: { movementId: string; effectiveDate: string; dateLabel: string; shift: 'DS' | 'NS' | null; deadline: string }[]
  late: { effectiveDate: string; dateLabel: string; shift: 'DS' | 'NS' | null; minutesLate: number }[]
}

export default function EscalateArrivalModal({
  target, onClose, onFiled,
}: {
  target: EscalateTarget
  onClose: () => void
  onFiled: (claimedMovementIds: string[], result: EscalateArrivalResult) => void
}) {
  // The button that opened this dialog. Radix returns focus only to a registered DialogTrigger and there is none here.
  const openerRef = useRef<HTMLElement | null>(null)
  const [checked, setChecked] = useState<Set<string>>(() => new Set(target.missed.map((m) => m.movementId)))
  const [narrative, setNarrative] = useState<string>(() => {
    // Initialise from all missed dates.
    return buildChronicNarrative({
      windowDays: target.windowDays,
      missed: target.missed.map((m) => ({ effectiveDate: m.effectiveDate, shift: m.shift, deadline: m.deadline })),
      late: target.late.map((l) => ({ effectiveDate: l.effectiveDate, shift: l.shift, minutesLate: l.minutesLate })),
    })
  })
  const safeRefresh = useSafeRefresh()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Re-derive narrative when the checkbox set changes so the user sees live
  // feedback — they can still edit afterward (the textarea is free-form).
  useEffect(() => {
    const missed = target.missed.filter((m) => checked.has(m.movementId))
    setNarrative(buildChronicNarrative({
      windowDays: target.windowDays,
      missed: missed.map((m) => ({ effectiveDate: m.effectiveDate, shift: m.shift, deadline: m.deadline })),
      late: target.late.map((l) => ({ effectiveDate: l.effectiveDate, shift: l.shift, minutesLate: l.minutesLate })),
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checked])

  function toggle(id: string) {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function submit() {
    const claimed = target.missed.filter((m) => checked.has(m.movementId)).map((m) => m.movementId)
    if (claimed.length === 0) { setError('Select at least one missed date to charge.'); return }
    setSubmitting(true)
    setError(null)
    try {
      const result = await escalateArrivalChronic({
        guard_id: target.guardId,
        detachment_id: target.detachmentId,
        claimed_movement_ids: claimed,
        narrativeOverride: narrative.trim() || undefined,
      })
      setSubmitting(false)
      // The server answered. A returned error wrote nothing and revalidated nothing: if an earlier rejected attempt owed a re-read, do it now.
      const owed = noteServerReached()
      if (!result.ok) {
        setError(result.error)
        if (owed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      onFiled(claimed, result) // parent closes + updates on success
    } catch (e) {
      if (isNextRedirect(e)) return // navigating away — no error text
      addBreadcrumbLazy('action.rejected', 'arrival-compliance:escalate')
      // The call itself rejected (network drop, deploy): the escalation may have landed with only the response lost.
      // Re-read once so the list behind this modal shows the truth; the modal keeps what was typed.
      setError(actionFailureText(e, maybeDoneText('Filing the case', 'filed')))
      setSubmitting(false)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  // Radix owns Escape, backdrop click, scroll lock and the focus trap; the opener gets focus back via onCloseAutoFocus; dismissal is blocked while filing.
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !submitting) onClose() }}>
      <DialogContent
        className="max-h-[88dvh] overflow-y-auto sm:max-w-lg"
        onInteractOutside={(e) => { if (submitting) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (submitting) e.preventDefault() }}
        onOpenAutoFocus={() => { openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }}
        onCloseAutoFocus={(e) => {
          // Put focus back on the opener unless it left the page (a filed row or a cleared bulk bar removes it).
          const opener = openerRef.current
          if (opener?.isConnected) { e.preventDefault(); opener.focus() }
        }}
      >
        <DialogHeader>
          <DialogTitle>File a discipline case</DialogTitle>
          <DialogDescription>
            This files a discipline case for <strong>{target.guardName}</strong> at {target.detachmentName ?? '—'} for
            missing arrival confirmations. A blotter number is given only when you confirm, so check the dates first.
          </DialogDescription>
        </DialogHeader>

        {/* Missed dates — checkboxes */}
        <div>
          <div className="mb-1 text-xs font-medium text-muted-foreground">Missed arrivals to charge</div>
          <ul className="max-h-40 space-y-1 overflow-y-auto rounded-lg border p-2">
            {target.missed.map((m) => (
              <li key={m.movementId} className="flex items-center gap-2 text-sm">
                <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
                  {/* tap-ok: the wrapping <label> above is a real 44x44 box and
                      forwards the tap — a native checkbox cannot grow itself. */}
                  <input
                    type="checkbox"
                    id={`missed-${m.movementId}`}
                    checked={checked.has(m.movementId)}
                    onChange={() => toggle(m.movementId)}
                    disabled={submitting}
                    className="size-4 rounded border-input"
                  />
                </label>
                <label htmlFor={`missed-${m.movementId}`} className="cursor-pointer">
                  {m.dateLabel}
                </label>
                <span className="text-xs text-muted-foreground">{m.shift ?? '—'}</span>
              </li>
            ))}
          </ul>
        </div>

        {/* Late context — read-only */}
        {target.late.length > 0 && (
          <div className="text-xs text-muted-foreground">
            Late (context, not charged):{' '}
            {target.late.map((l) => `${l.dateLabel} (+${l.minutesLate}m)`).join(' · ')}
          </div>
        )}

        {/* Editable narrative */}
        <div className="grid gap-1.5">
          <Label htmlFor="escalate-arrival-narrative" className="text-xs">What the case will say (you can edit it)</Label>
          <Textarea
            id="escalate-arrival-narrative"
            value={narrative}
            onChange={(e) => setNarrative(e.target.value)}
            rows={4}
            className={TAP_MD}
            disabled={submitting}
          />
        </div>

        {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="button" className={TAP_MD} onClick={submit} disabled={submitting}>
            {submitting ? 'Filing…' : 'File discipline case'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
