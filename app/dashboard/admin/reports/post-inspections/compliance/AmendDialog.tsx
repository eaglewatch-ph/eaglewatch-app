'use client'

// Admin amend dialog: post / guard / shift, with a required reason. Mirrors
// the amendDAR action contract (optimistic lock included). Guard on post can
// be re-pointed either to a real employee record (via EmployeePicker) or a
// manual free-text name (for guards without a system record); post
// reassignment reuses the same shift-vs-post compatibility rule the server
// enforces, auto-snapping the shift client-side so the round trip almost
// never bounces.

import { useEffect, useRef, useState } from 'react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import type { EmployeeSearchResult } from '@/lib/employee-search'
import type { SubmissionDetail } from '@/lib/post-inspections/load-compliance'
import type { InspectionShift } from '@/lib/post-inspections/types'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { isPageCovered } from '@/lib/auth/page-cover'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { amendInspectionSubmission } from './actions'

export default function AmendDialog({ detail, onClose, onAmended }: {
  detail: SubmissionDetail
  onClose: () => void
  onAmended: () => void
}) {
  const s = detail.submission
  const [postId, setPostId] = useState(s.post_id)
  const [shift, setShift] = useState<InspectionShift>(s.shift)
  // Guard: EmployeePicker (real record) takes priority over the manual name
  // field when both are touched — see `submit()`. `pickedGuard` starts null
  // (the picker shows the current guard via defaultValue/defaultLabel, but
  // onChange only fires on an explicit user action).
  const [pickedGuard, setPickedGuard] = useState<EmployeeSearchResult | null>(null)
  const [guardName, setGuardName] = useState(s.guard_name_snapshot ?? '')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  // Always mounted while open — the parent (SubmissionDrawer) unmounts this
  // on close, so pass `true` (mirrors EscalateArrivalModal).
  useFocusTrap(true, dialogRef)

  // Escape-to-close + body-scroll lock, mirroring EscalateArrivalModal.
  // This dialog is nested inside a Radix Sheet. Radix's DismissableLayer
  // registers its Escape handler on `document` with `{ capture: true }`
  // (@radix-ui/react-use-escape-keydown) — a plain bubble-phase `window`
  // listener fires only at the very end of the bubble phase, long after
  // that has already run, so the Sheet closes (taking the amend dialog
  // down with it as an unwanted side effect). The capture phase walks
  // outer → inner (`window` → `document` → … → target), so a capture-phase
  // listener on `window` is invoked BEFORE any capture listener on
  // `document`, regardless of mount/registration order. Registering here
  // with `capture: true` and calling stopPropagation() therefore halts the
  // event before it ever reaches Radix's document listener, so Escape
  // closes only this dialog, not the parent Sheet.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // The account-mismatch cover is up: this dialog is the previous user's; keys on the cover must not close it.
      if (isPageCovered()) return
      // Always swallow Escape so it can't reach the Sheet; only close when
      // not mid-amend (mirrors EscalateArrivalModal's !submitting guard).
      e.preventDefault()
      e.stopPropagation()
      if (!busy) onClose()
    }
    window.addEventListener('keydown', onKey, true)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = prevOverflow
    }
  }, [busy, onClose])

  // The currently-selected post, for the shift compatibility rule below.
  const selectedPost = detail.posts.find((p) => p.id === postId) ?? null

  // Mirrors the server's defense-in-depth check (amendInspectionSubmission
  // rejects a shift that doesn't match the effective post's shift_filter) —
  // when the selected post only takes one shift, snap to it automatically
  // so the round trip to the server almost never bounces.
  useEffect(() => {
    if (selectedPost?.shift_filter === 'DS' || selectedPost?.shift_filter === 'NS') {
      setShift(selectedPost.shift_filter)
    }
  }, [selectedPost])

  async function submit() {
    if (busy) return
    setBusy(true); setError(null)
    const patch: Parameters<typeof amendInspectionSubmission>[0]['patch'] = {}
    if (postId !== s.post_id) patch.postId = postId
    if (shift !== s.shift) patch.shift = shift
    if (pickedGuard && pickedGuard.id !== s.guard_id) {
      patch.guardId = pickedGuard.id
    } else if (!pickedGuard && guardName.trim() !== (s.guard_name_snapshot ?? '')) {
      patch.guardId = null
      patch.guardNameManual = guardName.trim()
    }
    const res = await amendInspectionSubmission({
      submissionId: s.id, patch, reason, expectedUpdatedAt: s.updated_at,
    })
    setBusy(false)
    if ('error' in res) { setError(res.error); return }
    onAmended()
  }

  return (
    <div
      ref={dialogRef}
      // tap-ok: full-screen dismiss backdrop. `inset-0` is already the whole
      // viewport — there is nothing to grow, and it is not a control a thumb aims
      // for. The dialog's own buttons are the targets.
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/40 p-4"
      role="dialog" aria-modal="true" aria-label="Amend submission"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="w-full max-w-sm rounded-lg bg-white p-4 shadow-lg">
        <h3 className="font-semibold">Amend submission</h3>
        <p className="mt-1 text-xs text-gray-500">
          Marks the submission as amended and records the change in the audit log.
          Round and day re-attribute automatically from the filing time.
        </p>
        <label className="mt-3 block text-sm">
          <span className="text-gray-600">Post</span>
          <select className={cn('mt-1 w-full rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_SELECT_MD)} value={postId}
            onChange={(e) => setPostId(e.target.value)}>
            {detail.posts.map((p) => (
              <option key={p.id} value={p.id}>
                {p.post_code} — {p.post_name}{p.is_active ? '' : ' (inactive)'}
              </option>
            ))}
          </select>
        </label>
        <label className="mt-2 block text-sm">
          <span className="text-gray-600">Shift</span>
          <select className={cn('mt-1 w-full rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_SELECT_MD)} value={shift}
            onChange={(e) => setShift(e.target.value as InspectionShift)}>
            <option value="DS" disabled={selectedPost?.shift_filter === 'NS'}>DS</option>
            <option value="NS" disabled={selectedPost?.shift_filter === 'DS'}>NS</option>
          </select>
          {selectedPost?.shift_filter === 'DS' || selectedPost?.shift_filter === 'NS' ? (
            <span className="mt-0.5 block text-xs text-gray-500">
              This post only takes {selectedPost.shift_filter} duty.
            </span>
          ) : null}
        </label>
        <div className="mt-2">
          <span className="block text-sm text-gray-600">Guard on post</span>
          <EmployeePicker
            name="amend_guard"
            defaultValue={s.guard_id ?? ''}
            defaultLabel={s.guard_name_snapshot ?? ''}
            placeholder="Search by name or guard code…"
            onChange={setPickedGuard}
            inlineResults
            className="mt-1"
          />
          <label className="mt-1.5 block text-xs">
            <span className="text-gray-500">or type a name</span>
            <input className={cn('mt-1 w-full rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_MD)} value={guardName}
              onChange={(e) => setGuardName(e.target.value)} placeholder="Guard name" />
          </label>
        </div>
        <label className="mt-2 block text-sm">
          <span className="text-gray-600">Reason (required)</span>
          <textarea className={cn('mt-1 w-full rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_MD)} rows={2}
            value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="Why is this being amended?" />
        </label>
        {error && <p role="alert" className="mt-2 text-sm text-rose-600">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose}
            className={cn('rounded-md border px-3 py-1.5 text-sm hover:bg-gray-50', TAP_MD)}>Cancel</button>
          <button type="button" onClick={submit} disabled={busy || !reason.trim()}
            className={cn('rounded-md bg-gray-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50', TAP_MD)}>
            {busy ? 'Amending…' : 'Amend'}
          </button>
        </div>
      </div>
    </div>
  )
}
