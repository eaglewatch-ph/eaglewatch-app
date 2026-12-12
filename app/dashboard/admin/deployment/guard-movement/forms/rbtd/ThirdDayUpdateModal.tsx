'use client'

import { useEffect, useState } from 'react'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { fetchThirdDayUpdates, fileThirdDayUpdate, deleteThirdDayUpdate } from './decision-support-actions'
import EagerUploader from '@/components/reports/EagerUploader'
import type { PendingThirdDayUpdate } from '../shared/ScreeningCriteria'
import { cn } from '@/lib/utils'
import { useQuickFileToggle } from '../shared/quick-file-toggle-context'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { attachmentFileName, thirdDayAttachmentHref } from '@/lib/movements/attachment-ref'

export type ThirdDayUpdateRow = {
  id: string
  report_date: string
  condition_update: string | null
  contacted_by: string | null
  filed_during_rbtd_review: boolean
  created_at: string
  submitted_by: string | null
  attachment_url: string | null
}

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  parentMovementId: string | null
  guardId: string
  leaveType: 'sick' | 'emergency' | 'paternity' | 'maternity' | null
  canAdd: boolean
  userId: string
  // Day-one pending mode: when true, there is no parent leave row yet. Updates
  // are staged into `pendingUpdates` (via `onAddPending`) instead of being
  // written to the DB, and the host files them once the leave is saved.
  pendingMode?: boolean
  pendingUpdates?: PendingThirdDayUpdate[]
  onAddPending?: (u: PendingThirdDayUpdate) => void
  onDeletePending?: (index: number) => void
}

export default function ThirdDayUpdateModal({
  open, onOpenChange, parentMovementId, guardId, leaveType, canAdd, userId,
  pendingMode = false, pendingUpdates = [], onAddPending, onDeletePending,
}: Props) {
  // Another account is signed in under a kept quick-file panel: saving or deleting a filed update would run on THAT account's
  // cookie, so both are locked. Staging an update in pending mode writes nothing (the host files it on submit, which is locked).
  const submitLocked = !!useQuickFileToggle()?.submitLocked
  const writeLocked = submitLocked && !pendingMode
  const [rows, setRows] = useState<ThirdDayUpdateRow[]>([])
  const [loading, setLoading] = useState(false)

  const [addOpen, setAddOpen] = useState(false)
  const [newDate, setNewDate] = useState('')
  const [newCondition, setNewCondition] = useState('')
  const [newContactedBy, setNewContactedBy] = useState('')
  const [attachmentState, setAttachmentState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    ;(async () => {
      const { createClient: createBrowserClient } = await import('@/lib/supabase/client')
      const supabase = createBrowserClient()
      const { data: { user } } = await supabase.auth.getUser()
      if (!cancelled) setCurrentUserId(user?.id ?? null)
    })()
    return () => { cancelled = true }
  }, [open])

  useEffect(() => {
    if (!open || !parentMovementId) return
    let cancelled = false
    setLoading(true)
    fetchThirdDayUpdates(parentMovementId).then((r) => {
      if (!cancelled) {
        setRows(r)
        setLoading(false)
      }
    })
    return () => { cancelled = true }
  }, [open, parentMovementId])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>3rd-Day Leave Updates</DialogTitle>
        </DialogHeader>
        {pendingMode && (
          <>
            {pendingUpdates.length === 0 ? (
              <p className="text-sm text-gray-500">No 3rd-day updates staged yet. Add one below — it&apos;ll be saved when you submit the leave.</p>
            ) : (
              <ul className="space-y-2">
                {pendingUpdates.map((u, i) => (
                  <li key={i} className="border-b pb-2 text-sm">
                    <div className="flex justify-between">
                      <strong>{u.reportDate}</strong>
                      <div className="flex items-center gap-1">
                        <span className="rounded bg-blue-100 px-2 py-0.5 text-xs font-semibold text-blue-800">
                          staged
                        </span>
                        <button
                          type="button"
                          onClick={() => onDeletePending?.(i)}
                          className={cn(TAP_ICON_MD, 'ml-2 rounded p-1 text-xs text-red-600 hover:bg-red-50 hover:text-red-700')}
                          title="Remove this staged 3rd-day update"
                        >
                          🗑
                        </button>
                      </div>
                    </div>
                    <div className="text-gray-600">{u.conditionUpdate || '—'}</div>
                    {u.contactedBy && (
                      <div className="text-xs text-gray-500">via {u.contactedBy}</div>
                    )}
                    {u.attachmentUrl && (
                      // A staged update has no row yet, so there is nothing for the viewing route to authorise: name the file instead of linking it.
                      <div className="text-xs mt-0.5 text-gray-500">
                        Attached: {attachmentFileName(u.attachmentUrl)} — viewable after save
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {!pendingMode && loading && <p className="text-sm text-gray-500">Loading…</p>}
        {!pendingMode && !loading && rows.length === 0 && (
          <p className="text-sm text-gray-500">No 3rd-day updates filed yet.</p>
        )}
        {!pendingMode && !loading && rows.length > 0 && (
          <ul className="space-y-2">
            {rows.map((r) => (
              <li key={r.id} className="border-b pb-2 text-sm">
                <div className="flex justify-between">
                  <strong>{r.report_date}</strong>
                  <div className="flex items-center gap-1">
                    {r.filed_during_rbtd_review && (
                      <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">
                        filed retroactively
                      </span>
                    )}
                    {r.submitted_by === currentUserId && (
                      <button
                        type="button"
                        onClick={async () => {
                          if (submitLocked) return
                          setDeletingId(r.id)
                          setDeleteError(null)
                          const res = await deleteThirdDayUpdate(r.id)
                          setDeletingId(null)
                          if (!res.ok) { setDeleteError(res.error); return }
                          setRows((prev) => prev.filter((row) => row.id !== r.id))
                        }}
                        disabled={deletingId === r.id || submitLocked}
                        aria-disabled={submitLocked || undefined}
                        className={cn(TAP_ICON_MD, 'ml-2 rounded p-1 text-xs text-red-600 hover:bg-red-50 hover:text-red-700 disabled:opacity-40')}
                        title="Delete this 3rd-day update (only yours)"
                      >
                        {deletingId === r.id ? '⏳' : '🗑'}
                      </button>
                    )}
                  </div>
                </div>
                <div className="text-gray-600">{r.condition_update || '—'}</div>
                {r.contacted_by && (
                  <div className="text-xs text-gray-500">via {r.contacted_by}</div>
                )}
                {r.attachment_url && (
                  <div className="text-xs mt-0.5">
                    <a href={thirdDayAttachmentHref(r.id)} target="_blank" rel="noopener noreferrer" className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-600 hover:underline')}>
                      View attachment
                    </a>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {deleteError && (
          <p className="mt-1 text-xs text-red-600">{deleteError}</p>
        )}
        {canAdd && (
          <div className="mt-3 border-t pt-3">
            <button
              type="button"
              className={cn(TAP_MD, 'rounded bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-blue-700')}
              onClick={() => { setAddOpen((o) => !o); if (addOpen) setSaveError(null) }}
            >
              {addOpen ? 'Cancel' : '+ Add 3rd-Day Update Now'}
            </button>
            {addOpen && (
              <div className="mt-3 space-y-2 rounded border border-gray-200 p-3">
                <div>
                  <label className="text-xs font-medium text-gray-600">Report date</label>
                  <input
                    type="date"
                    value={newDate}
                    onChange={(e) => setNewDate(e.target.value)}
                    className={cn(TAP_MD, 'mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm')}
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-600">Condition update</label>
                  <textarea
                    rows={2}
                    value={newCondition}
                    onChange={(e) => setNewCondition(e.target.value)}
                    placeholder="What did the guard report on this date?"
                    className={cn(TAP_MD, 'mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm resize-none')}
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-600">Contacted by</label>
                  <input
                    type="text"
                    value={newContactedBy}
                    onChange={(e) => setNewContactedBy(e.target.value)}
                    placeholder="Name of supervisor / SA who took the call"
                    className={cn(TAP_MD, 'mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm')}
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-600">Optional attachment (photo or document)</label>
                  <EagerUploader
                    name="attachment_url"
                    bucket="movement-documents"
                    folder="guard-movements/3rd_day_attachment"
                    userId={userId}
                    accept=".pdf,.jpg,.jpeg,.png,image/*"
                    capture={undefined}
                    onStateChange={(st) => setAttachmentState({ url: st.urls[0] ?? null, pending: st.pending, hasError: st.hasError })}
                  />
                </div>
                {saveError && (
                  <p className="text-xs text-red-600">{saveError}</p>
                )}
                <button
                  type="button"
                  disabled={saving || writeLocked || !newDate || !leaveType || (!parentMovementId && !pendingMode)}
                  aria-disabled={writeLocked || undefined}
                  onClick={async () => {
                    if (!leaveType || writeLocked) return

                    if (attachmentState.pending) { setSaveError('Attachment still uploading…'); return }
                    if (attachmentState.hasError) { setSaveError('Attachment failed to upload — retry or remove it.'); return }

                    // Day-one pending mode: stage the update with the already-uploaded URL.
                    // The host files it against the leave once `submitMovement` returns the id.
                    if (pendingMode) {
                      setSaveError(null)
                      onAddPending?.({
                        reportDate: newDate,
                        conditionUpdate: newCondition.trim() || null,
                        contactedBy: newContactedBy.trim() || null,
                        attachmentUrl: attachmentState.url,
                      })
                      setNewDate('')
                      setNewCondition('')
                      setNewContactedBy('')
                      setAttachmentState({ url: null, pending: false, hasError: false })
                      setAddOpen(false)
                      return
                    }

                    if (!parentMovementId) return
                    setSaving(true)
                    setSaveError(null)

                    const attachmentUrl = attachmentState.url

                    const res = await fileThirdDayUpdate({
                      guardId,
                      parentMovementId,
                      reportDate: newDate,
                      conditionUpdate: newCondition.trim() || null,
                      contactedBy: newContactedBy.trim() || null,
                      leaveType,
                      attachmentUrl,
                    })
                    if (!res.ok) {
                      setSaveError(res.error)
                      setSaving(false)
                      return
                    }
                    // Refresh list
                    const r = await fetchThirdDayUpdates(parentMovementId)
                    setRows(r)
                    // Reset form
                    setNewDate('')
                    setNewCondition('')
                    setNewContactedBy('')
                    setAttachmentState({ url: null, pending: false, hasError: false })
                    setAddOpen(false)
                    setSaving(false)
                  }}
                  className={cn(TAP_MD, 'rounded bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed')}
                >
                  {saving ? 'Saving…' : 'Save'}
                </button>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
