'use client'

// Mobile-first filing form (PR3). Controlled AnswerMap drives the shared
// InspectionFormRenderer (live flag hints on); photo questions upload
// eagerly via EagerUploader (per-question instance); GPS captured by
// LocationCapture hidden inputs; draft autosaved via useControlledDraft
// (photos persist under EagerUploader's own draftKey sub-namespace).

import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import EagerUploader from '@/components/reports/EagerUploader'
import LocationCapture from '@/components/reports/LocationCapture'
import InspectionFormRenderer, { type AnswerMap } from '@/components/post-inspections/InspectionFormRenderer'
import { draftKey, removeDraft } from '@/lib/forms/draft-storage'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { useIsSuperAdmin } from '@/lib/use-is-super-admin'
import { validateAnswer, validateAnswers } from '@/lib/post-inspections/filing'
import type { QuestionDraft } from '@/lib/post-inspections/form'
import type { InspectionShift } from '@/lib/post-inspections/types'
import type { DarPrefillEntry } from '@/lib/post-inspections/load-filing'
import { submitInspection } from '../actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type RosterGuard = { guardId: string; name: string; postCode: string; shift: InspectionShift }
type PhotoState = { pending: boolean; hasError: boolean; urls: string[] }

export default function InspectionFilingForm({
  userId, detachmentId, detachmentName, post, shift, versionId, questions, prefill, rosterGuards,
}: {
  userId: string
  detachmentId: string
  detachmentName: string
  post: { id: string; post_code: string; post_name: string }
  shift: InspectionShift
  versionId: string
  questions: QuestionDraft[]
  prefill: DarPrefillEntry | null
  rosterGuards: RosterGuard[]
}) {
  const router = useRouter()
  const formRef = useRef<HTMLFormElement>(null)
  const errorBoxRef = useRef<HTMLDivElement>(null)
  const isSuperAdmin = useIsSuperAdmin()
  const [isPending, startTransition] = useTransition()
  const [errors, setErrors] = useState<string[]>([])
  const [fieldErrors, setFieldErrors] = useState<Record<string, string | null>>({})

  // Failed-submit errors render above the sticky button — bring them into
  // view so a scrolled-down phone user isn't left wondering why nothing filed.
  useEffect(() => {
    if (errors.length > 0) errorBoxRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [errors])

  const [answers, setAnswers] = useState<AnswerMap>({})
  const [guardId, setGuardId] = useState<string | null>(prefill?.guard_id ?? null)
  const [guardNameManual, setGuardNameManual] = useState('')
  const [changingGuard, setChangingGuard] = useState(false)
  const [photos, setPhotos] = useState<Record<string, PhotoState>>({})

  const storageKey = draftKey('post-inspection', userId, `${detachmentId}:${post.id}:${shift}`)
  // FLAT snapshot: answer values spread at the top level (question_keys are
  // uuids — no collision with the 'g:' guard fields). Flat keeps isPristine
  // meaningful: an untouched form (all '') never writes a blank draft, so no
  // phantom "Draft" chip appears on the home page after merely opening a form.
  //
  // 'g:guardId' encoding — must stay pristine-compatible: '' means "unchanged
  // from the initial prefill" (so merely opening a prefilled form writes no
  // draft, and a stale draft never overrides a fresh next-day DAR prefill);
  // '__cleared__' means "explicitly cleared to no-guard"; anything else is an
  // explicitly chosen guard id.
  const snapshot: Record<string, string> = {
    ...answers,
    'g:guardId': guardId === (prefill?.guard_id ?? null) ? '' : (guardId ?? '__cleared__'),
    'g:guardName': guardNameManual,
  }
  const { restored, clear } = useControlledDraft(snapshot, { storageKey })
  // Apply the restored draft once, in an effect (never setState during render).
  const appliedRestore = useRef(false)
  useEffect(() => {
    if (!restored || appliedRestore.current) return
    appliedRestore.current = true
    const restoredAnswers: AnswerMap = {}
    for (const [k, v] of Object.entries(restored)) {
      if (typeof v !== 'string') continue
      // Mirror the snapshot encoding: '__cleared__' → restore the explicit
      // no-guard choice; a real id → restore it; '' = "unchanged from the
      // prefill at save time" → leave today's (possibly fresh) prefill alone.
      if (k === 'g:guardId') { if (v === '__cleared__') setGuardId(null); else if (v) setGuardId(v) }
      else if (k === 'g:guardName') setGuardNameManual(v)
      else restoredAnswers[k] = v
    }
    if (Object.keys(restoredAnswers).length > 0) setAnswers(restoredAnswers)
  }, [restored])

  const photoKeys = useMemo(
    () => questions.filter((q) => q.type === 'photo').map((q) => q.question_key),
    [questions],
  )

  // One <option> per guard: the same guard can appear on both DS and NS DAR
  // rows — dedupe by guardId, preferring the entry matching the filing shift.
  // Map.set on an existing key keeps the original insertion slot, so the
  // loader's name ordering is preserved.
  const guardOptions = useMemo(() => {
    const byId = new Map<string, RosterGuard>()
    for (const g of rosterGuards) {
      const prev = byId.get(g.guardId)
      if (!prev || (g.shift === shift && prev.shift !== shift)) byId.set(g.guardId, g)
    }
    return [...byId.values()]
  }, [rosterGuards, shift])

  const prefillGuardName = prefill?.guard_name ?? null
  const selectedName =
    guardId === prefill?.guard_id ? prefillGuardName
    : rosterGuards.find((g) => g.guardId === guardId)?.name ?? null

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fd = new FormData(e.currentTarget)

    // Merge finished photo URLs into the answer map for validation + payload.
    const merged: AnswerMap = { ...answers }
    for (const key of photoKeys) merged[key] = photos[key]?.urls[0] ?? ''

    const problems = validateAnswers(questions, merged)
    if (photoKeys.some((k) => photos[k]?.pending)) problems.unshift('Photo upload still in progress — wait for ✓ done.')
    const lat = fd.get('latitude') as string
    const lng = fd.get('longitude') as string
    if ((!lat || !lng) && !isSuperAdmin) problems.unshift('GPS location is required — tap Try again on the GPS row.')
    if (problems.length > 0) {
      setErrors(problems)
      setFieldErrors(Object.fromEntries(questions.map((q) => [q.question_key, validateAnswer(q, merged[q.question_key] ?? '')])))
      return
    }
    setErrors([])

    startTransition(async () => {
      const result = await submitInspection({
        detachmentId,
        postId: post.id,
        shift,
        templateVersionId: versionId,
        answers: merged,
        guardId,
        guardNameManual: guardId ? null : (guardNameManual.trim() || null),
        darEntryId: prefill?.dar_entry_id ?? null,
        latitude: lat ? Number(lat) : null,
        longitude: lng ? Number(lng) : null,
        accuracyM: (fd.get('accuracy') as string) ? Number(fd.get('accuracy')) : null,
      })
      if ('error' in result) { setErrors([result.error]); return }
      clear()
      removeDraft(storageKey)
      // Also clear the per-question EagerUploader photo drafts: the draft key
      // has no date/round, so a surviving photo draft would be restored as the
      // NEXT round's (or day's) photo evidence.
      for (const k of photoKeys) removeDraft(`${storageKey}:photos:${k}`)
      // FlashToast on the home page fires the success toast then strips the
      // param — no replay on refresh (unlike a searchParam-driven banner).
      // No FLASH_DRAFT_CLEAR entry for this key on purpose: the exact draft
      // is cleared above; a prefix-clear would wipe the supervisor's other
      // posts' unsubmitted drafts (key is per det:post:shift).
      router.push(`/dashboard/supervisors-portal/inspections?det=${encodeURIComponent(detachmentId)}&flash=inspection_submitted`)
    })
  }

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="space-y-4">
      {/* Guard card — prefilled from today's DAR, changeable (change recorded). */}
      <section className="rounded-lg border bg-card p-3 space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Guard on post</p>
        {!changingGuard ? (
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium">
                {selectedName ?? (guardNameManual.trim() || 'No guard on today’s DAR')}
              </p>
              <p className="text-xs text-gray-500">
                {prefill ? 'Prefilled from today’s DAR' : 'No DAR filed for this post today'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setChangingGuard(true)}
              // Negative margins expand the 44px hit area without moving layout.
              className={`shrink-0 -m-2 p-3 text-sm font-medium text-blue-600 hover:underline ${TAP_ALWAYS}`}
            >
              Change
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-600">Guard (from today’s DAR)</span>
              <select
                className="h-11 w-full rounded-md border bg-background px-2 text-sm"
                value={guardId ?? ''}
                onChange={(e) => { setGuardId(e.target.value || null); if (e.target.value) setGuardNameManual('') }}
              >
                <option value="">— Not on today’s DAR (type a name below) —</option>
                {guardOptions.map((g) => (
                  <option key={g.guardId} value={g.guardId}>
                    {g.name}{g.postCode ? ` — ${g.postCode}` : ''} ({g.shift})
                  </option>
                ))}
              </select>
            </label>
            {!guardId && (
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-600">Guard name (not in roster)</span>
                <input
                  type="text"
                  placeholder="e.g. Dela Cruz, Juan"
                  className="h-11 w-full rounded-md border bg-background px-2 text-sm"
                  value={guardNameManual}
                  onChange={(e) => setGuardNameManual(e.target.value)}
                />
              </label>
            )}
            <button
              type="button"
              onClick={() => setChangingGuard(false)}
              className={`-m-2 p-3 text-sm font-medium text-blue-600 hover:underline ${TAP_ALWAYS}`}
            >
              Done
            </button>
          </div>
        )}
      </section>

      <InspectionFormRenderer
        questions={questions}
        values={answers}
        onChange={(key, value) => {
          setAnswers((prev) => ({ ...prev, [key]: value }))
          const question = questions.find((q) => q.question_key === key)
          if (question) setFieldErrors((prev) => ({ ...prev, [key]: validateAnswer(question, value) }))
        }}
        showFlagHints
        errors={fieldErrors}
        showErrors
        renderPhoto={(q) => (
          <EagerUploader
            name={`photo_${q.question_key}`}
            folder="post-inspections"
            userId={userId}
            draftKey={`${storageKey}:photos:${q.question_key}`}
            onStateChange={(s) => setPhotos((prev) => ({ ...prev, [q.question_key]: s }))}
          />
        )}
      />

      <section className="rounded-lg border bg-card p-3">
        <LocationCapture required />
      </section>

      {errors.length > 0 && (
        <div ref={errorBoxRef} role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 space-y-1">
          {errors.map((err) => <p key={err}>{err}</p>)}
        </div>
      )}

      {/* Sticky submit (mobile-first). */}
      <div className="sticky bottom-[calc(4.5rem+env(safe-area-inset-bottom))] md:bottom-4 z-10">
        <button
          type="submit"
          disabled={isPending}
          className={`w-full rounded-lg bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-lg hover:bg-blue-700 disabled:opacity-60 ${TAP_ALWAYS}`}
        >
          {isPending ? 'Submitting…' : `Submit inspection — ${detachmentName}`}
        </button>
      </div>
    </form>
  )
}
