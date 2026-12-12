'use client'

import { useEffect, useRef, useState } from 'react'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import type { IasRecordDraft } from '@/lib/ias/types'
import { saveIasRecord, getIasRecord } from '../../actions-ias'
import { IAS_TEMPLATES } from '@/lib/ias/templates'
import InlineFieldError from '@/components/forms/InlineFieldError'
import { TAP_MD, TAP_SELECT_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useQuickFileToggle } from '../shared/quick-file-toggle-context'
import { isoToPhtLocal } from '@/lib/datetime/pht'
import { useFilingReview, type FilingOutcome } from '@/components/reports/ai-grammar/useFilingReview'
import { buildFilingSegments, IAS_SHEET_FILING_FIELDS, finalTextByKey, grammarParam } from '@/lib/ai-grammar/filing-normalise'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  guardId: string
  activeLeaveMovementId: string | null
  detachmentId: string | null
  existingIasId: string | null
  onSaved: (id: string) => void
  /** Whether the current user has discipline-staff authority to fill Section C.
   *  Passed down from the parent server component via getAdminAccess() so no
   *  classification logic ships to the browser. */
  canEditSectionC: boolean
}

const SUBMIT_LOCKED_MESSAGE = 'This phone is signed in to a different account, so this form can’t be sent.'

export default function IasFormSheet({
  open, onOpenChange, guardId, activeLeaveMovementId, detachmentId,
  existingIasId, onSaved, canEditSectionC: canEditSectionCProp,
}: Props) {
  const [draft, setDraft] = useState<IasRecordDraft>({
    guard_id: guardId,
    detachment_id: detachmentId,
    parent_movement_id: activeLeaveMovementId ?? undefined,
  })
  const [acknowledged, setAcknowledged] = useState(false)
  const [doSign, setDoSign] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 3b: the filing-time wording review. `loaded` is the narrative as getIasRecord returned it (the edit baseline).
  const filing = useFilingReview({ kind: 'ias', surface: 'ias-save', enabled: open })
  const { cancel: cancelFiling } = filing
  const [loaded, setLoaded] = useState<Record<string, string | null> | null>(null)

  // A sheet closed by its parent (not only by X / Escape / Cancel) never keeps a step alive to save later.
  useEffect(() => { if (!open) cancelFiling() }, [open, cancelFiling])

  // Load existing draft if editing
  useEffect(() => {
    if (!open || !existingIasId) return
    let cancelled = false
    getIasRecord(existingIasId).then((rec) => {
      if (!cancelled && rec) {
        // Cast: the DB row carries extra fields beyond IasRecordDraft (id, blotter, etc.).
        // The form only displays/edits the draft subset.
        // The two timestamptz fields are bound to <input type="datetime-local">,
        // which only accepts a bare PHT wall-clock — hand it the stored instant
        // rendered in PHT, not the raw ISO (a browser silently blanks an
        // unparseable value, and the raw digits would read 8h off anyway).
        const row = rec as unknown as IasRecordDraft
        setDraft({
          ...row,
          incident_when: isoToPhtLocal(row.incident_when) || null,
          time_observed: isoToPhtLocal(row.time_observed) || null,
        })
        setLoaded({
          incident_who: row.incident_who ?? null, incident_what: row.incident_what ?? null,
          incident_where: row.incident_where ?? null, incident_why: row.incident_why ?? null,
        })
      }
    })
    return () => { cancelled = true }
  }, [open, existingIasId])

  function update<K extends keyof IasRecordDraft>(key: K, value: IasRecordDraft[K]) {
    setDraft((d) => ({ ...d, [key]: value }))
  }

  // Section C is editable only when the user has discipline-staff authority AND
  // the commander has already signed Section B.
  const canEditSectionC = canEditSectionCProp && Boolean(draft.commander_signed_at)

  // The commander-acknowledge gate should not block a DO re-save when
  // Section B was already signed in a prior session.
  const commanderSignedAlready = Boolean(draft.commander_signed_at)
  // Another account is signed in under a kept quick-file panel: this sheet writes on THAT account's cookie, so it cannot save.
  const submitLocked = !!useQuickFileToggle()?.submitLocked
  // handleSave awaits the wording review (it waits on the check and then on the writer), so the lock can land after it started:
  // read it through a ref right before the save, and close an open review the moment the lock turns on (as MovementPanel does).
  const submitLockedRef = useRef(submitLocked)
  useEffect(() => { submitLockedRef.current = submitLocked })
  useEffect(() => { if (submitLocked) cancelFiling() }, [submitLocked, cancelFiling])
  const saveDisabled = saving || (!commanderSignedAlready && !acknowledged)

  async function handleSave() {
    // The commander-acknowledge gate (and the saving lock and the different-account lock) run BEFORE the paid step: no
    // check is spent on a save the sheet would refuse.
    if (saveDisabled) return
    if (submitLockedRef.current) return
    setSaving(true)
    setError(null)
    // A new record sends every non-empty field; an existing record only what changed since it was loaded.
    // The sheet has no deviation input, so only who / what / where / why are ever sent.
    let out: FilingOutcome
    try {
      const segments = buildFilingSegments(IAS_SHEET_FILING_FIELDS.map(({ field, label }) => ({
        field, label,
        text: String((draft as Record<string, unknown>)[field] ?? ''),
        ...(existingIasId && loaded ? { baseline: loaded[field] ?? null } : {}),
      })))
      out = await filing.begin({ context: { existingId: existingIasId }, segments })
    } catch {
      out = { status: 'proceed', grammar: null, ran: false }   // the step never blocks a save
    }
    if (out.status === 'busy') return                       // the first attempt still owns the saving state
    if (out.status === 'cancelled') {
      setSaving(false)
      if (submitLockedRef.current) setError(SUBMIT_LOCKED_MESSAGE)
      return
    }
    // The review may have ended (or been confirmed) after the account changed: saving now would run on that account's cookie.
    if (submitLockedRef.current) { setSaving(false); setError(SUBMIT_LOCKED_MESSAGE); return }
    const grammar = out.grammar
    const applied = grammar ? (finalTextByKey(grammar) as Partial<IasRecordDraft>) : {}
    const payload = {
      ...draft,
      ...applied,
      commander_signed_at: acknowledged ? new Date().toISOString() : draft.commander_signed_at ?? null,
      discipline_officer_sign: doSign,
    }
    // The grammar metadata is a SEPARATE trailing parameter (the action spreads the draft into the write) and is
    // passed only when the writer decided: an auto-skip is the original two-argument call.
    const res = grammar
      ? await saveIasRecord(payload, existingIasId, grammarParam(grammar))
      : await saveIasRecord(payload, existingIasId)
    setSaving(false)
    if (res.ok) {
      // The sheet stays mounted: show the applied text, so a second Save never overwrites it with the stale typed text.
      if (grammar) setDraft((d) => ({ ...d, ...applied }))
      filing.reset()
      onSaved(res.id)
      onOpenChange(false)
    } else {
      setError(res.error)
    }
  }

  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) filing.cancel(); onOpenChange(o) }}>
      <SheetContent className="max-w-2xl overflow-y-auto">
        <SheetHeader>
          <SheetTitle>Investigation Action Slip</SheetTitle>
        </SheetHeader>

        {filing.step && <div className="mt-4 px-4">{filing.step}</div>}
        <div className={cn('mt-4 space-y-4 px-4', filing.active && 'hidden')}>
          {/* Every input is locked from the moment Save is pressed (the kinds read, the check, the save itself): the payload is
              built from the draft as it was then, so anything typed in that window would be silently dropped. */}
          <fieldset disabled={saving} className="min-w-0 border-0 p-0 m-0 space-y-4">
          {/* Template picker */}
          <div className="mb-3">
            <label className="text-xs font-semibold text-gray-600 uppercase tracking-wider">
              Start from a template (optional)
            </label>
            <select
              onChange={(e) => {
                const tpl = IAS_TEMPLATES.find((t) => t.id === e.target.value)
                if (!tpl) return
                setDraft((d) => ({
                  ...d,
                  offense: tpl.offense || d.offense,
                  incident_who: tpl.who || d.incident_who,
                  incident_what: tpl.what || d.incident_what,
                  incident_where: tpl.where || d.incident_where,
                  incident_why: tpl.why || d.incident_why,
                  // Don't pre-fill incident_when (it's datetime-local; user picks)
                }))
                // Reset the select so user can re-apply / pick different template
                e.target.value = ''
              }}
              className={cn('mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_SELECT_MD)}
              defaultValue=""
            >
              <option value="">— Choose a template —</option>
              {IAS_TEMPLATES.map((t) => (
                <option key={t.id} value={t.id}>{t.label}</option>
              ))}
            </select>
            <p className="mt-1 text-xs text-gray-500">
              Templates pre-fill the 5W fields. Always edit to match the specific incident.
            </p>
          </div>

          {/* Section A — Incident Report */}
          <h3 className="text-sm font-semibold">A. Incident Report</h3>
          <input
            type="text"
            placeholder="Who"
            value={draft.incident_who ?? ''}
            onChange={(e) => update('incident_who', e.target.value)}
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
          />
          <input
            type="text"
            placeholder="What"
            value={draft.incident_what ?? ''}
            onChange={(e) => update('incident_what', e.target.value)}
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
          />
          <input
            type="text"
            placeholder="Where"
            value={draft.incident_where ?? ''}
            onChange={(e) => update('incident_where', e.target.value)}
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
          />
          <input
            type="datetime-local"
            placeholder="When"
            value={draft.incident_when ?? ''}
            onChange={(e) => update('incident_when', e.target.value)}
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
          />
          <textarea
            placeholder="Why"
            rows={3}
            value={draft.incident_why ?? ''}
            onChange={(e) => update('incident_why', e.target.value)}
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
          />

          {/* Section B — Supervisor's Recommendation */}
          <h3 className="text-sm font-semibold pt-2">B. Supervisor&apos;s Recommendation</h3>
          <input
            type="text"
            placeholder="Offense"
            value={draft.offense ?? ''}
            onChange={(e) => update('offense', e.target.value)}
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              type="number"
              placeholder="Demerits (offense)"
              value={draft.demerits_offense ?? ''}
              onChange={(e) =>
                update('demerits_offense', e.target.value === '' ? null : Number(e.target.value))
              }
              className={cn('rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
            />
            <input
              type="number"
              placeholder="Total demerits (6mo)"
              value={draft.demerits_total_6mo ?? ''}
              onChange={(e) =>
                update('demerits_total_6mo', e.target.value === '' ? null : Number(e.target.value))
              }
              className={cn('rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
            />
          </div>
          <select
            value={draft.post_suspension_action ?? ''}
            onChange={(e) =>
              update('post_suspension_action',
                (e.target.value || null) as 'return' | 'do_not_return' | null)
            }
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_SELECT_MD)}
          >
            <option value="">Post-suspension action…</option>
            <option value="return">Return to my unit</option>
            <option value="do_not_return">Do not return</option>
          </select>

          {/* Section C — Action Taken */}
          {!canEditSectionC ? (
            <div className="mt-4 rounded border border-dashed border-gray-300 bg-gray-50 p-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">
                C. Action Taken
              </p>
              <p className="mt-1 text-xs italic text-gray-500">
                {canEditSectionCProp
                  ? 'Awaiting Detachment Commander signature on Section B.'
                  : 'Filled by Discipline staff.'}
              </p>
              {/* If existing C data is already set, show it readonly */}
              {(draft.action_taken || draft.suspension_no_days || draft.rtb_date) && (
                <div className="mt-2 space-y-1 text-xs text-gray-700">
                  {draft.action_taken && (
                    <div><strong>Action:</strong> {draft.action_taken}</div>
                  )}
                  {draft.suspension_no_days && (
                    <div><strong>Suspension days:</strong> {draft.suspension_no_days}</div>
                  )}
                  {draft.suspension_duration && (
                    <div><strong>Duration note:</strong> {draft.suspension_duration}</div>
                  )}
                  {draft.rtb_date && (
                    <div><strong>RTB date:</strong> {draft.rtb_date}</div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="mt-4 rounded border border-blue-200 bg-blue-50 p-3 space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-blue-700">
                C. Action Taken (Discipline)
              </p>
              <div>
                <label className="text-xs font-medium text-gray-700">Action taken</label>
                <textarea
                  rows={2}
                  value={draft.action_taken ?? ''}
                  onChange={(e) => update('action_taken', e.target.value)}
                  placeholder="e.g., 5-day suspension; resume on RTB date."
                  className={cn('mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm resize-none', TAP_MD)}
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-xs font-medium text-gray-700">Suspension days</label>
                  <input
                    type="number"
                    value={draft.suspension_no_days ?? ''}
                    onChange={(e) =>
                      update('suspension_no_days', e.target.value === '' ? null : Number(e.target.value))
                    }
                    className={cn('mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-700">RTB date</label>
                  <input
                    type="date"
                    value={draft.rtb_date ?? ''}
                    onChange={(e) => update('rtb_date', e.target.value || null)}
                    className={cn('mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
                  />
                </div>
              </div>
              <div>
                <label className="text-xs font-medium text-gray-700">Duration note (optional)</label>
                <input
                  type="text"
                  value={draft.suspension_duration ?? ''}
                  onChange={(e) => update('suspension_duration', e.target.value || null)}
                  placeholder="e.g., 5 days plus 30 days deferred"
                  className={cn('mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
                />
              </div>
              <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
                <Checkbox
                  className={TAP_SLOP_FIXED_MD}
                  checked={doSign}
                  onCheckedChange={(v) => setDoSign(v === true)}
                />
                I acknowledge and sign for Discipline.
              </label>
            </div>
          )}

          {/* E-signature (Commander) — only shown when commander hasn't signed yet */}
          {!commanderSignedAlready && (
            <label className={cn(TAP_MD, 'mt-2 flex items-center gap-2 text-sm')}>
              <Checkbox
                className={TAP_SLOP_FIXED_MD}
                checked={acknowledged}
                onCheckedChange={(v) => setAcknowledged(v === true)}
              />
              I acknowledge and sign as Detachment Commander.
            </label>
          )}
          </fieldset>

          <InlineFieldError message={error} />

          <div className="flex gap-2 pt-3">
            <Button className={TAP_MD} onClick={handleSave} disabled={saveDisabled || submitLocked} aria-disabled={saveDisabled || submitLocked || undefined}>
              {saving ? 'Saving…' : 'Save IAS'}
            </Button>
            <Button className={TAP_MD} variant="outline" onClick={() => { filing.cancel(); onOpenChange(false) }} disabled={saving}>
              Cancel
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  )
}
