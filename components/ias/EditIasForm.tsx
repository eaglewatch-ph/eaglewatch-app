'use client'
import { useState } from 'react'
import { editIasIncident, type IasEditFields } from '@/lib/ias/correction-actions'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { isoToPhtLocal, phtLocalToIso } from '@/lib/datetime/pht'
import { cn } from '@/lib/utils'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useFilingReview, type FilingOutcome } from '@/components/reports/ai-grammar/useFilingReview'
import { buildFilingSegments, IAS_EDIT_FILING_FIELDS, finalTextByKey, grammarParam } from '@/lib/ai-grammar/filing-normalise'

export type EditableIas = {
  id: string
  blotter_case_no: string | null
  deviation: string | null
  incident_who: string | null
  incident_what: string | null
  incident_where: string | null
  incident_when: string | null
  incident_why: string | null
  time_observed: string | null
}

const FIELDS: { key: keyof IasEditFields; label: string; type: 'text' | 'textarea' | 'datetime' }[] = [
  { key: 'deviation', label: 'Deviation', type: 'text' },
  { key: 'incident_who', label: 'Who', type: 'text' },
  { key: 'incident_what', label: 'What', type: 'textarea' },
  { key: 'incident_where', label: 'Where', type: 'text' },
  { key: 'incident_when', label: 'When', type: 'datetime' },
  { key: 'incident_why', label: 'Why', type: 'textarea' },
  { key: 'time_observed', label: 'Time observed', type: 'datetime' },
]

export function EditIasForm({ ias, onClose }: { ias: EditableIas; onClose: () => void }) {
  const safeRefresh = useSafeRefresh()
  const [vals, setVals] = useState<Record<string, string>>(() => ({
    deviation: ias.deviation ?? '', incident_who: ias.incident_who ?? '', incident_what: ias.incident_what ?? '',
    incident_where: ias.incident_where ?? '', incident_when: isoToPhtLocal(ias.incident_when),
    incident_why: ias.incident_why ?? '', time_observed: isoToPhtLocal(ias.time_observed),
  }))
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const filing = useFilingReview({ kind: 'ias', surface: 'ias-edit' })

  async function submit() {
    // The reason check runs BEFORE the paid step: no check is spent on a save the form would refuse.
    if (!reason.trim()) { setError('A reason is required.'); return }
    setSubmitting(true); setError(null)   // true through the whole step: Escape / backdrop cannot close the dialog mid-step
    const fields: IasEditFields = {
      deviation: vals.deviation || null, incident_who: vals.incident_who || null, incident_what: vals.incident_what || null,
      incident_where: vals.incident_where || null, incident_why: vals.incident_why || null,
      // datetime-local → PHT-anchored instant (canonical helper)
      incident_when: phtLocalToIso(vals.incident_when),
      time_observed: phtLocalToIso(vals.time_observed),
    }
    // Only the narrative that changed since the dialog opened is checked (dates and unchanged text never are).
    let out: FilingOutcome
    try {
      const segments = buildFilingSegments(IAS_EDIT_FILING_FIELDS.map(({ field, label }) => ({
        field, label, text: vals[field] ?? '', baseline: ias[field as keyof EditableIas],
      })))
      out = await filing.begin({ context: { iasId: ias.id }, segments })
    } catch {
      out = { status: 'proceed', grammar: null, ran: false }   // the step never blocks a save
    }
    if (out.status === 'busy') return                       // the first attempt still owns the submitting state
    if (out.status === 'cancelled') { setSubmitting(false); return }
    const grammar = out.grammar
    // `fields` already carries `value || null`, the same persisted form the step reviewed.
    const finalFields: IasEditFields = grammar ? { ...fields, ...(finalTextByKey(grammar) as Partial<IasEditFields>) } : fields
    try {
      const input = { iasId: ias.id, fields: finalFields, reason }
      // The grammar parameter is passed ONLY when the writer decided; an auto-skip is the original one-argument call.
      const r = grammar ? await editIasIncident(input, grammarParam(grammar)) : await editIasIncident(input)
      const owed = noteServerReached() // an ok runs the refresh below; a returned error owes the refresh an earlier rejection left
      if (!r.ok) {
        setError(r.error)
        // Awaited before the lock drops, so the form stays disabled until the probe is decided.
        if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        setSubmitting(false)
        return
      }
      filing.reset()
      await safeRefresh() // the action revalidates nothing; awaited so the form stays locked until the refreshed IAS is decided, then close
      onClose()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'ias:edit')
      // The call itself rejected (network drop, deploy, server crash): the edit may have landed with only the response lost,
      // so repaint from the server's props once the probe passes. The form keeps the writer's text either way.
      setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
      if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      setSubmitting(false)
    }
  }

  // Radix drives Escape / backdrop-click / scroll-lock / focus-trap / return-focus.
  // Block dismissal while a request is in flight (preserves the submitting lock).
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !submitting) onClose() }}>
      <DialogContent
        className="max-h-[88dvh] overflow-y-auto overscroll-contain sm:max-w-lg"
        onInteractOutside={(e) => { if (submitting) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (submitting) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle>Edit IAS{ias.blotter_case_no ? ` — ${ias.blotter_case_no}` : ''}</DialogTitle>
          <DialogDescription>Edits the incident details only. Recommendation / action stay in the RBTD form.</DialogDescription>
        </DialogHeader>

        {filing.step}
        <div className={cn('grid gap-3', filing.active && 'hidden')}>
          {FIELDS.map((f) => {
            const id = `ias-edit-${String(f.key)}`
            return (
              <div key={f.key} className="grid gap-1.5">
                <Label htmlFor={id} className="text-xs">{f.label}</Label>
                {f.type === 'textarea' ? (
                  <Textarea
                    id={id}
                    value={vals[f.key as string]}
                    onChange={(e) => setVals((p) => ({ ...p, [f.key]: e.target.value }))}
                    rows={3}
                    disabled={submitting}
                  />
                ) : (
                  <Input
                    id={id}
                    type={f.type === 'datetime' ? 'datetime-local' : 'text'}
                    value={vals[f.key as string]}
                    onChange={(e) => setVals((p) => ({ ...p, [f.key]: e.target.value }))}
                    disabled={submitting}
                  />
                )}
              </div>
            )
          })}
          <div className="grid gap-1.5">
            <Label htmlFor="ias-edit-reason" className="text-xs">
              Reason for edit <span className="text-rose-600">*</span>
            </Label>
            <Input
              id="ias-edit-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              required
              aria-required="true"
              aria-invalid={!!error}
              disabled={submitting}
            />
          </div>
        </div>

        {error && <p role="alert" className={cn('text-xs text-rose-600', filing.active && 'hidden')}>{error}</p>}

        <DialogFooter className={cn(filing.active && 'hidden')}>
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button type="button" onClick={submit} disabled={submitting}>
            {submitting ? 'Saving…' : 'Save changes'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
