'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { X } from 'lucide-react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { addRetroExemption, removeRetroExemption } from './actions'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'

export interface ExemptionRow { id: string; curriculumId: string; curriculumName: string; detachmentId: string; detachmentName: string | null; reason: string | null }
export interface EnforcedCurriculumOption { id: string; name: string }

const AFTER_REMOVAL = {
  off: 'Nothing changes for guards while enforcement is off.',
  soft: 'Guards there who have not complied see the reminder banner again.',
  hard: 'Guards there who are past the grace period are locked until they comply.',
}

export function RetroExemptionsPanel({ exemptions, enforcedCurricula, mode }: {
  exemptions: ExemptionRow[]; enforcedCurricula: EnforcedCurriculumOption[]
  /** Removing an exemption can only lock anybody in hard mode. */
  mode: keyof typeof AFTER_REMOVAL
}) {
  const safeRefresh = useSafeRefresh()
  const [isSaving, start] = useTransition()
  const [curriculumId, setCurriculumId] = useState(enforcedCurricula[0]?.id ?? '')
  const [det, setDet] = useState<{ id: string; name: string } | null>(null)
  const [reason, setReason] = useState('')
  const [removing, setRemoving] = useState<ExemptionRow | null>(null)

  function add() {
    if (!curriculumId || !det) { toast.error('Pick a curriculum and a detachment.'); return }
    start(async () => {
      let repaint = false
      try {
        const res = await addRetroExemption(curriculumId, det.id, reason || null)
        // The server answered. The action revalidates nothing: an ok is followed by the refresh, a returned error
        // only owes one when an earlier rejected add left it owed.
        const refreshOwed = noteServerReached()
        if (res.ok) { toast.success('Exemption added.'); setDet(null); setReason(''); await safeRefresh({ startTransition: start }) } else { toast.error(res.error); repaint = refreshOwed }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:exemption-add')
        toast.error(actionFailureText(e, 'Add failed — check your connection and try again. The exemption may already be added.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Awaited inside the transition (`isSaving` locks the form until the probe is decided); the typed reason stays on screen.
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition: start })
      }
    })
  }
  function remove(id: string) {
    start(async () => {
      let repaint = false
      try {
        const res = await removeRetroExemption(id)
        const refreshOwed = noteServerReached() // as in add()
        if (res.ok) { toast.success('Exemption removed.'); await safeRefresh({ startTransition: start }) } else { toast.error(res.error); repaint = refreshOwed }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:exemption-remove')
        toast.error(actionFailureText(e, 'Remove failed — check your connection and try again. The exemption may already be removed.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        if (repaint) await safeRefresh({ startTransition: start })
        // The confirm box stays up, locked, until here: closed inside the transition, it goes when the new rows land.
        start(() => setRemoving(null))
      }
    })
  }

  // Turning enforcement off for a curriculum keeps its exemptions listed; removing one of those changes nothing now.
  const removingEnforced = enforcedCurricula.some((c) => c.id === removing?.curriculumId)

  if (enforcedCurricula.length === 0) return null
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="text-xs font-medium">Exemptions <span className="font-normal text-muted-foreground">— sites where a curriculum is not enforced</span></div>
      {exemptions.length === 0 && <p className="text-xs text-muted-foreground">No exemptions.</p>}
      {exemptions.length > 0 && (
        <ul className="space-y-1">
          {exemptions.map((x) => (
            <li key={x.id} className="flex items-center justify-between gap-2 text-xs">
              <span className="min-w-0 break-words">{x.curriculumName} · {x.detachmentName ?? x.detachmentId}{x.reason ? ` — ${x.reason}` : ''}</span>
              <Button type="button" variant="ghost" size="icon" disabled={isSaving} onClick={() => setRemoving(x)} className={cn('size-7 text-muted-foreground hover:text-danger-fg', TAP_ICON_MD)} aria-label="Remove exemption"><X aria-hidden="true" className="h-3.5 w-3.5" /></Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-end gap-2 pt-1">
        <label className="flex min-w-0 max-w-full flex-col gap-1 text-xs font-medium">
          Curriculum
          <select value={curriculumId} onChange={(e) => setCurriculumId(e.target.value)} disabled={isSaving} className={cn('min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1.5 text-base font-normal md:text-sm', TAP_SELECT_MD)}>
            {enforcedCurricula.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <div className={cn('flex min-w-[12rem] flex-col gap-1', isSaving && 'pointer-events-none opacity-50')}>
          <span className="text-xs font-medium">Detachment</span>
          <DetachmentPicker
            name="retro-exemption-detachment"
            onChange={(d) => setDet(d ? { id: d.id, name: d.name } : null)}
          />
        </div>
        <label className="flex min-w-0 flex-col gap-1 text-xs font-medium">
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)" disabled={isSaving} className={cn('rounded-md border border-input bg-background px-2 py-1.5 text-base font-normal md:text-sm', TAP_MD)} />
        </label>
        <Button type="button" variant="outline" disabled={isSaving} onClick={add} className={TAP_MD}>Add exemption</Button>
      </div>
      {removing && (
        <ConfirmActionDialog
          open onOpenChange={(o) => { if (!o) setRemoving(null) }}
          title="Remove this exemption?"
          description={removingEnforced ? <>
            <span className="break-words font-medium">{removing.curriculumName}</span> is enforced at{' '}
            <span className="break-words font-medium">{removing.detachmentName ?? 'this site'}</span> again. {AFTER_REMOVAL[mode]}
          </> : <>
            <span className="break-words font-medium">{removing.curriculumName}</span> is not enforced now, so nothing
            changes for guards. If it is enforced again, it will apply at{' '}
            <span className="break-words font-medium">{removing.detachmentName ?? 'this site'}</span> too.
          </>}
          confirmLabel="Remove exemption" confirmVariant={removingEnforced && mode === 'hard' ? 'destructive' : 'default'}
          pending={isSaving} pendingLabel="Removing…"
          onConfirm={() => remove(removing.id)}
        />
      )}
    </div>
  )
}
