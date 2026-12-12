'use client'
// Client half of the narrative save protocol (spec §5.2). See the rules at
// the top of Task 8 in docs/superpowers/plans/2026-09-25-ai-grammar-review.md.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { readDraft, removeDraft, writeDraft } from '@/lib/forms/draft-storage'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { NARRATIVE_FIELD_LABELS, type NarrativeField, type NarrativeValues } from '@/lib/reports/narrative-fields'
import { parseNarrativeDraft, planAdopt, type NarrativeSnapshot } from '@/lib/reports/narrative-merge'
import { mergeRecovery, parseRecoveryV2, type RecoveryEntry, type RecoveryV2, type RecoverySource } from './narrative-recovery'
import { sameIgnoringNewlineStyle } from '@/lib/ai-grammar/newlines'
import { toast } from 'sonner'

type SaveState = { success?: boolean; narrativeRev?: number; narrative?: NarrativeValues } | undefined

export type NarrativeFormApi = {
  snapshot: NarrativeSnapshot
  baseInputs: ReactNode
  field: (f: NarrativeField) => {
    name: NarrativeField
    defaultValue: string
    readOnly: boolean
    ref: (el: HTMLTextAreaElement | null) => void
    onInput: (e: React.FormEvent<HTMLTextAreaElement>) => void
  }
  adopt: (next: NarrativeSnapshot) => void
  conflicts: NarrativeField[]
  reloadConflicts: () => void
  keepMine: () => void
  staleDraft: RecoveryV2 | null
  dismissStaleDraft: () => void
  discardDraft: () => void
  /** Recovery could not be persisted — the form must pause other draft autosaves that could strip the sources. */
  storageDegraded: boolean
  /** Cancel edit mode without saving: drop dirty flags and the in-flight draft, then adopt anything a conflict was holding back. */
  discardEdits: () => void
  /** A held update was adopted on its own because nothing typed conflicts with it any more — announced politely until the next input. */
  updatedNotice: boolean
}

const DRAFT_DEBOUNCE_MS = 500

export function useNarrativeForm({ fields, initial, saveState, pending = false, draftKey, legacyDraftKey }: {
  fields: readonly NarrativeField[]
  initial: NarrativeSnapshot
  saveState?: SaveState
  /** The form's submit is in flight — narrative controls become read-only. */
  pending?: boolean
  /** Enables the narrative draft (guard revise form only). */
  draftKey?: string
  /** The form's native (useNativeDraft) key — older drafts there may still hold narrative text. */
  legacyDraftKey?: string
}): NarrativeFormApi {
  const [snapshot, setSnapshot] = useState<NarrativeSnapshot>(initial)
  const snapRef = useRef(snapshot)
  snapRef.current = snapshot
  const els = useRef<Partial<Record<NarrativeField, HTMLTextAreaElement | null>>>({})
  const dirty = useRef<Set<NarrativeField>>(new Set())
  const pendingNext = useRef<NarrativeSnapshot | null>(null)
  const [conflicts, setConflicts] = useState<NarrativeField[]>([])
  const [staleDraft, setStaleDraft] = useState<RecoveryV2 | null>(null)
  const [storageDegraded, setStorageDegraded] = useState(false)
  const [updatedNotice, setUpdatedNotice] = useState(false)
  const noticeShown = useRef(false)
  const setNotice = (v: boolean) => { if (noticeShown.current !== v) { noticeShown.current = v; setUpdatedNotice(v) } }
  // A save is in flight (read live by the input handler, which must never adopt mid-save) and the save-settlement bookkeeping.
  const pendingRef = useRef(pending)
  pendingRef.current = pending
  const saveStateRef = useRef(saveState)
  saveStateRef.current = saveState
  const retryHeldAfterSave = useRef(false)
  const attemptStartResult = useRef<SaveState>(undefined)
  const prevPending = useRef(pending)

  // Draft capture: values are copied here AT INPUT TIME; the timer only writes them.
  const captured = useRef<NarrativeValues>({})
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelTimer = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null } }
  const writeCaptured = useCallback(() => {
    if (!draftKey || Object.keys(captured.current).length === 0) return
    writeDraft(draftKey, { rev: snapRef.current.rev, texts: captured.current }, Date.now())
  }, [draftKey])

  /** A field became clean (typed back to its original): persist the REDUCED capture now — other dirty fields kept — or remove the
   * stored draft when none remain. A remount at the same rev must not restore text the user already reverted. draft-storage is the
   * safe wrapper (every storage call is try/catch). */
  const persistReduced = useCallback(() => {
    if (!draftKey) return
    cancelTimer()
    if (Object.keys(captured.current).length === 0) removeDraft(draftKey)
    else writeDraft(draftKey, { rev: snapRef.current.rev, texts: captured.current }, Date.now())
  }, [draftKey])

  const setEl = (f: NarrativeField, v: string | null | undefined) => {
    const el = els.current[f]
    if (el) el.value = v ?? ''
  }

  const adopt = useCallback((next: NarrativeSnapshot) => {
    const plan = planAdopt(snapRef.current, dirty.current, next, fields)
    if (plan.conflicts.length > 0) { pendingNext.current = next; setConflicts(plan.conflicts); return }
    if (!plan.advance) return
    for (const f of plan.reconcile) setEl(f, next.values[f])
    pendingNext.current = null
    setConflicts([])
    snapRef.current = next
    setSnapshot(next)
  }, [fields])

  /** The reviewer typed the last conflicting field back to its original (or a save that blocked that settled without a fresh
   * success): re-offer the CURRENT held snapshot to planAdopt. All-or-nothing, exactly like an update that arrived with nothing typed —
   * a still-dirty conflicting field keeps the notice (with the reduced list), otherwise the rev, bases and every changed clean field
   * move together. Surviving captured edits are then re-persisted against the ADOPTED rev (never against the old one, which a remount
   * would treat as stale recovery). draft-storage is the safe wrapper; a refused write only flags storageDegraded. The recovery entry
   * is not touched. */
  const adoptHeld = useCallback(() => {
    const held = pendingNext.current
    if (!held) return
    if (held.rev <= snapRef.current.rev) { pendingNext.current = null; setConflicts([]); return }   // superseded meanwhile
    adopt(held)
    if (snapRef.current !== held) return                                                            // still conflicted: reduced notice
    setNotice(true)
    if (draftKey && Object.keys(captured.current).length > 0) {
      cancelTimer()
      if (!writeDraft(draftKey, { rev: held.rev, texts: captured.current }, Date.now())) setStorageDegraded(true)
    }
  }, [adopt, draftKey])

  const discardDraft = useCallback(() => {
    cancelTimer()
    captured.current = {}
    if (draftKey) removeDraft(draftKey)
  }, [draftKey])

  /** Cancelling edit mode without saving: drop the in-progress edit's dirty flags and pending
   * draft write (but keep the on-disk draft/recovery — discardDraft/dismissStaleDraft own those),
   * then adopt whatever snapshot a conflict was holding back, now that dirty is clear. */
  const discardEdits = useCallback(() => {
    cancelTimer()
    captured.current = {}
    dirty.current.clear()
    setConflicts([])
    const next = pendingNext.current
    pendingNext.current = null
    if (next) adopt(next)
  }, [adopt])

  const recoveryKey = draftKey ? `${draftKey}:recovery` : null

  // Restore once. Only a valid draft written at the CURRENT rev re-enters the
  // form; everything else goes to the persistent recovery store, shown read-only.
  useEffect(() => {
    if (!draftKey || !recoveryKey) return
    const server = snapRef.current.values
    const differs = (f: NarrativeField, v: string) => (v === '' ? null : v) !== (server[f] ?? null)
    const now = Date.now()
    const existingStored = readDraft(recoveryKey)
    const existing = parseRecoveryV2(existingStored?.data, fields, existingStored?.savedAt ?? now)

    // Collect — nothing is removed yet. Legacy additions are pushed first, so
    // a legacy + stale pair that differ keep that order in the panel.
    type Addition = { field: NarrativeField; text: string; source: RecoverySource; savedAt: number }
    const additions: Addition[] = []
    const legacy = legacyDraftKey ? readDraft(legacyDraftKey) : null
    const legacyRest: Record<string, unknown> | null = legacy ? { ...legacy.data } : null
    let legacyHadNarrative = false
    if (legacyRest) {
      for (const f of fields) {
        const v = legacyRest[f]
        if (typeof v !== 'string') continue
        delete legacyRest[f]
        legacyHadNarrative = true
        if (differs(f, v)) additions.push({ field: f, text: v, source: 'earlier_draft', savedAt: legacy!.savedAt })
      }
    }
    const stored = readDraft(draftKey)
    const own = stored ? parseNarrativeDraft(stored.data, fields) : null
    const ownIsCurrent = !!own && own.rev === snapRef.current.rev
    if (stored && !ownIsCurrent) {
      for (const [f, v] of Object.entries(own?.texts ?? {}) as [NarrativeField, string][]) {
        if (differs(f, v)) additions.push({ field: f, text: v, source: 'later_draft', savedAt: stored.savedAt })
      }
    }

    const { next: recovery, changed } = mergeRecovery(existing, additions)

    // Persist recovery FIRST. Only a confirmed write lets us touch the sources.
    // Showing unchanged recovery text rewrites nothing, so its expiry never moves.
    const persisted = !changed || writeDraft(recoveryKey, recovery, existingStored?.savedAt ?? now)
    if (persisted) {
      if (legacyDraftKey && legacyRest && legacyHadNarrative) writeDraft(legacyDraftKey, legacyRest, legacy!.savedAt)
      if (stored && !ownIsCurrent) removeDraft(draftKey)
    } else {
      setStorageDegraded(true)   // sources left intact; the form pauses its native autosave
    }

    if (ownIsCurrent) {
      for (const [f, v] of Object.entries(own!.texts) as [NarrativeField, string][]) {
        setEl(f, v); dirty.current.add(f); captured.current[f] = v
      }
    }
    if (Object.keys(recovery.entries).length > 0) setStaleDraft(recovery)
  }, [draftKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Unmount: cancel the timer and flush what was captured (never read cleared refs).
  useEffect(() => () => { if (timer.current) { cancelTimer(); writeCaptured() } }, [writeCaptured])

  // Server props moved (revalidated page).
  useEffect(() => { adopt(initial) }, [initial.rev]) // eslint-disable-line react-hooks/exhaustive-deps

  // A successful save. Controls were read-only while it was pending, so every
  // narrative value on screen is what was TYPED; the saved text is what the server returns (they differ when the
  // filing step applied a suggestion).
  useEffect(() => {
    if (!saveState?.success || saveState.narrativeRev === undefined || !saveState.narrative) return
    dirty.current.clear()
    discardDraft()
    if (recoveryKey) removeDraft(recoveryKey)   // the report was saved — recovery is done
    setStaleDraft(null)
    // 3c (Codex plan review 1, finding 1): the save is DONE whatever its age (the bookkeeping above stands), but a reply
    // OLDER than the newest snapshot this form knows — one already adopted, or held back as a pending conflict because
    // the reviewer had typed in the field — is superseded. Its text must never reach the DOM: the hidden bases already
    // name the newer revision, and old text under new bases lets the next save overwrite the newer text.
    // Reconcile to the newest known snapshot instead (dirty is clear now, so every changed field is put on screen).
    const newest = pendingNext.current && pendingNext.current.rev > snapRef.current.rev ? pendingNext.current : snapRef.current
    if (saveState.narrativeRev < newest.rev) {
      // EVERY textarea goes to the newest snapshot — not only the fields planAdopt reports as changed. planAdopt compares the
      // newer snapshot with the OLD one, so a field that came back to its old value in the newer revision looks "unchanged"
      // and would keep the typed (saved-as-rev-2) text under a rev-3 base (Codex plan review 2, finding 1).
      for (const f of fields) setEl(f, newest.values[f] ?? snapRef.current.values[f])
      if (newest !== snapRef.current) adopt(newest)   // now advance the bases/snapshot to the text that is on screen
      return
    }
    // Put the SAVED text on screen for EVERY field the server returned, not only those that moved the snapshot:
    // the filing step can save text that differs from what was typed (a suggestion equal to the loaded text leaves
    // the snapshot untouched), and a textarea left on the typed text would overwrite the saved one on the next submit.
    for (const f of fields) { if (f in saveState.narrative) setEl(f, saveState.narrative[f]) }
    adopt({ rev: saveState.narrativeRev, values: { ...snapRef.current.values, ...saveState.narrative } })
  }, [saveState]) // eslint-disable-line react-hooks/exhaustive-deps

  // Save settlement (keyed on `pending` only, so it never replays an old successful save's cleanup). A revert that happened while a
  // save was in flight was deferred (retryHeldAfterSave). When the save settles WITHOUT a fresh success of THIS attempt — a failure, or
  // a filing step cancelled before dispatch (busy released, no new result) — the CURRENT held snapshot is retried once. A fresh
  // success is left to the success effect above (newest snapshot wins). "Fresh" = a different saveState object than the one recorded
  // when the attempt started: a form that keeps its last success mounted must not count it again.
  useEffect(() => {
    if (pending === prevPending.current) return
    prevPending.current = pending
    if (pending) { attemptStartResult.current = saveStateRef.current; return }
    const result = saveStateRef.current
    const freshSuccess = result !== attemptStartResult.current && !!result?.success
    const retry = retryHeldAfterSave.current
    retryHeldAfterSave.current = false
    if (retry && !freshSuccess) adoptHeld()
  }, [pending]) // eslint-disable-line react-hooks/exhaustive-deps

  const reloadConflicts = useCallback(() => {
    const next = pendingNext.current
    if (!next) return
    for (const f of conflicts) { setEl(f, next.values[f]); dirty.current.delete(f); delete captured.current[f] }
    adopt(next)
  }, [conflicts, adopt])

  // "Keep mine": stay on the old snapshot — the server's rev check then refuses
  // the save with a reload message (never a silent overwrite).
  const keepMine = useCallback(() => { pendingNext.current = null; setConflicts([]) }, [])

  const baseInputs = useMemo(() => (
    <>
      <input type="hidden" name="__narrative_rev" value={String(snapshot.rev)} />
      {fields.map((f) => <input key={f} type="hidden" name={`__base_${f}`} value={snapshot.values[f] ?? ''} />)}
    </>
  ), [snapshot, fields])

  const field = useCallback((f: NarrativeField) => ({
    name: f,
    defaultValue: snapshot.values[f] ?? '',
    readOnly: pending,
    ref: (el: HTMLTextAreaElement | null) => { els.current[f] = el },
    onInput: (e: React.FormEvent<HTMLTextAreaElement>) => {
      const value = e.currentTarget.value
      setNotice(false)
      // A textarea hands back LF where the saved text is CRLF (multipart turns every break into CRLF): a newline-style-only
      // difference is not an edit. Typing back to the original also makes the field clean again.
      if (sameIgnoringNewlineStyle(value, snapRef.current.values[f] ?? '')) {
        const wasDirty = dirty.current.delete(f)
        const wasCaptured = f in captured.current
        delete captured.current[f]
        if (wasDirty || wasCaptured) {
          persistReduced()
          // Nothing typed may conflict with the held update any more: offer it again — but never mid-save (the save's settlement decides).
          if (pendingNext.current) {
            if (pendingRef.current) retryHeldAfterSave.current = true
            else adoptHeld()
          }
        }
        return
      }
      dirty.current.add(f)
      if (!draftKey) return
      captured.current[f] = value
      cancelTimer()
      timer.current = setTimeout(() => { timer.current = null; writeCaptured() }, DRAFT_DEBOUNCE_MS)
    },
  }), [snapshot, pending, draftKey, writeCaptured, persistReduced, adoptHeld])

  return {
    snapshot, baseInputs, field, adopt, conflicts, reloadConflicts, keepMine,
    staleDraft,
    dismissStaleDraft: () => { if (recoveryKey) removeDraft(recoveryKey); setStaleDraft(null) },
    discardDraft,
    storageDegraded,
    discardEdits,
    updatedNotice,
  }
}

export function NarrativeConflictNotice({ form }: { form: NarrativeFormApi }) {
  // Rendered only while the announcement stands, so a form with nothing to announce keeps exactly today's markup.
  const live = form.updatedNotice
    ? <p role="status" aria-live="polite" className="text-sm text-green-800">Updated to the latest version.</p>
    : null
  if (form.conflicts.length === 0) return live
  const names = form.conflicts.map((f) => NARRATIVE_FIELD_LABELS[f]).join(' and ')
  return (
    <>
    {live}
    <div role="status" className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-900">
      {names} {form.conflicts.length > 1 ? 'were' : 'was'} updated while you were editing (possibly by an AI correction).{' '}
      <button type="button" className={`inline-flex items-center underline ${TAP_ALWAYS}`} onClick={form.reloadConflicts}>Reload {names}</button>
      {' · '}
      <button type="button" className={`inline-flex items-center underline ${TAP_ALWAYS}`} onClick={form.keepMine}>Keep mine</button>
    </div>
    </>
  )
}

const RECOVERY_SOURCE_LABELS: Record<RecoverySource, string> = {
  earlier_draft: 'Earlier draft',
  later_draft: 'Later draft',
  recovered: 'Recovered draft',
}

async function copyRecoveryText(text: string) {
  try {
    // navigator.clipboard is undefined in an insecure context / some older
    // mobile browsers — accessing .writeText on it throws synchronously,
    // which this try/catch still catches (it happens during expression
    // evaluation inside the try block, before the await).
    await navigator.clipboard.writeText(text)
    toast.success('Copied')
  } catch {
    toast.error("Couldn't copy")
  }
}

/** A draft that could not be safely restored, shown read-only so nothing is
 * lost — every distinct text per field, not just the most recent one. */
export function NarrativeStaleDraft({ form }: { form: NarrativeFormApi }) {
  if (!form.staleDraft) return null
  const entries = Object.entries(form.staleDraft.entries) as [NarrativeField, RecoveryEntry[]][]
  if (entries.length === 0) return null
  return (
    <div role="status" className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-900 space-y-3">
      <p>This report was changed since you saved this draft, so the form shows the latest version. Your draft is below and stays here until you dismiss it or save the report. Copy anything you still need.</p>
      {entries.map(([f, list]) => (
        <div key={f} className="space-y-1.5">
          <p className="text-xs font-semibold">{NARRATIVE_FIELD_LABELS[f]}</p>
          {list.map((entry, i) => (
            <div key={i} className="flex items-start justify-between gap-2">
              <p className="whitespace-pre-wrap text-gray-800 select-all">
                <span className="text-[11px] uppercase tracking-wide text-amber-700 mr-1">{RECOVERY_SOURCE_LABELS[entry.source]}:</span>
                {entry.text}
              </p>
              <button
                type="button"
                aria-label={`Copy ${RECOVERY_SOURCE_LABELS[entry.source]} for ${NARRATIVE_FIELD_LABELS[f]}`}
                className={`inline-flex items-center underline shrink-0 ${TAP_ALWAYS}`}
                onClick={() => copyRecoveryText(entry.text)}
              >Copy</button>
            </div>
          ))}
        </div>
      ))}
      <button type="button" className={`inline-flex items-center underline ${TAP_ALWAYS}`} onClick={form.dismissStaleDraft}>Dismiss</button>
    </div>
  )
}
