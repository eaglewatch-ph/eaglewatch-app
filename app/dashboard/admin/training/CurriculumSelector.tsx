'use client'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import type { TrainingCurriculum } from '@/types/training'
import { createCurriculum, updateCurriculum } from './actions'
import { normalizeTitle } from '@/lib/training/normalize-title'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export function CurriculumSelector({ curricula, selectedId, canEdit }: {
  curricula: TrainingCurriculum[]
  selectedId: string
  /** Training edit right: false hides Rename / New curriculum (createCurriculum / updateCurriculum refuse viewers). */
  canEdit: boolean
}) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [pending, start] = useTransition()
  const [form, setForm] = useState({ key: '', name: '', description: '', appliesTo: 'client', showToAll: false })
  const [err, setErr] = useState<string | null>(null)
  // True from a rejected create until the name is edited or a create succeeds: the rejected call may
  // have made the curriculum, so the refreshed list is checked before a retry can duplicate it.
  const [lastRejected, setLastRejected] = useState(false)

  const selected = curricula.find((c) => c.id === selectedId)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameForm, setRenameForm] = useState({ name: '', description: '' })
  const [renameErr, setRenameErr] = useState<string | null>(null)

  function select(id: string) { router.push(`/dashboard/admin/training?curriculum=${id}`) }
  function submit() {
    setErr(null)
    if (lastRejected && curricula.some((c) => normalizeTitle(c.name) === normalizeTitle(form.name))) {
      setErr(`A curriculum named "${form.name.trim()}" already exists — open it instead.`)
      return
    }
    start(async () => {
      let repaint = false
      try {
        const r = await createCurriculum({ key: form.key, name: form.name, description: form.description || null, appliesTo: form.appliesTo, showToAll: form.showToAll })
        // The server answered: ok revalidates (below); a returned error revalidates nothing, so a refresh owed by an
        // earlier rejected create (it may have landed) runs here. The typed form stays on screen: an unreachable server says so.
        const refreshOwed = noteServerReached()
        if (!r.ok) { setErr(r.error); repaint = refreshOwed; return }
        // createCurriculum revalidates, so the push is the only router call on success
        // (no refresh) and Back/Forward stay fresh.
        router.push(`/dashboard/admin/training?curriculum=${r.data!.id}`)
        setOpen(false)
        setLastRejected(false)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:create-curriculum')
        setLastRejected(true)
        setErr(actionFailureText(e, 'Create failed — check your connection and try again. The curriculum may already exist.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Awaited inside the transition: `pending` locks Create until the probe is decided. The dialog's form is local
        // state, so the fresh list (what the duplicate check reads) does not wipe it.
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition: start })
      }
    })
  }
  function openRename() {
    if (!selected) return
    setRenameErr(null)
    setRenameForm({ name: selected.name, description: selected.description ?? '' })
    setRenameOpen(true)
  }
  function submitRename() {
    setRenameErr(null)
    start(async () => {
      let repaint = false
      try {
        const r = await updateCurriculum(selectedId, { name: renameForm.name, description: renameForm.description || null })
        const refreshOwed = noteServerReached() // updateCurriculum's ok is followed by the refresh below; a returned error owes it here
        if (!r.ok) { setRenameErr(r.error); repaint = refreshOwed; return }
        setRenameOpen(false)
        await safeRefresh({ startTransition: start })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:rename-curriculum')
        setRenameErr(actionFailureText(e, 'Rename failed — check your connection and try again. The new name may already be saved.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition: start })
      }
    })
  }
  return (
    // flex-wrap + max-w-full: on a phone the long curriculum names plus both buttons ran
    // 150px past the screen and put the whole Training page into horizontal scroll.
    <div className="flex flex-wrap items-center gap-2">
      <select value={selectedId} onChange={(e) => select(e.target.value)} className={cn('max-w-full min-w-0 rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_SELECT_MD)}>
        {curricula.map((c) => <option key={c.id} value={c.id}>{c.name}{c.is_default ? ' (default)' : ''}{c.show_to_all ? ' — shown to all' : ''}{c.active ? '' : ' — inactive'}</option>)}
      </select>
      {canEdit && <button onClick={openRename} disabled={!selected} className={cn('rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-slate-50 disabled:opacity-50', TAP_MD)}>Rename</button>}
      {canEdit && <button onClick={() => setOpen(true)} className={cn('rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-slate-50', TAP_MD)}>New curriculum</button>}
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true" aria-label="New curriculum"
             onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false) }}>
          <div className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 shadow-lg">
            <h2 className="text-base font-semibold">New curriculum</h2>
            {err && <p className="text-sm text-red-600">{err}</p>}
            <label className="block text-sm">Name<input className={cn('mt-1 w-full rounded-md border px-2 py-1.5', TAP_MD)} value={form.name} onChange={(e) => { setForm({ ...form, name: e.target.value }); setLastRejected(false) }} /></label>
            <label className="block text-sm">Key<input className={cn('mt-1 w-full rounded-md border px-2 py-1.5 font-mono', TAP_MD)} value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value })} placeholder="foot_locker" /></label>
            <label className="block text-sm">Applies to
              <select className={cn('mt-1 w-full rounded-md border px-2 py-1.5', TAP_SELECT_MD)} value={form.appliesTo} onChange={(e) => setForm({ ...form, appliesTo: e.target.value })}>
                <option value="client">Client track</option>
                <option value="detachment">Detachment / post track</option>
                <option value="new_guard">General onboarding</option>
              </select>
            </label>
            <div>
              <label className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
                {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
                <input type="checkbox" checked={form.showToAll} onChange={(e) => setForm({ ...form, showToAll: e.target.checked })} />
                Show to all guards (optional track)
              </label>
              <p className="mt-0.5 text-xs text-slate-500">Renders in every guard&apos;s portal as an optional track — not assigned per detachment, not a completion requirement.</p>
            </div>
            <label className="block text-sm">Description<textarea className={cn('mt-1 w-full rounded-md border px-2 py-1.5', TAP_MD)} rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
            <div className="flex justify-end gap-2 pt-1">
              <button onClick={() => setOpen(false)} className={cn('rounded-md border px-3 py-1.5 text-sm', TAP_MD)}>Cancel</button>
              <button onClick={submit} disabled={pending} className={cn('rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50', TAP_MD)}>{pending ? 'Creating…' : 'Create'}</button>
            </div>
          </div>
        </div>
      )}
      {renameOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true" aria-label="Rename curriculum"
             onKeyDown={(e) => { if (e.key === 'Escape') setRenameOpen(false) }}>
          <div className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 shadow-lg">
            <h2 className="text-base font-semibold">Rename curriculum</h2>
            {renameErr && <p className="text-sm text-red-600">{renameErr}</p>}
            <label className="block text-sm">Name<input autoFocus className={cn('mt-1 w-full rounded-md border px-2 py-1.5', TAP_MD)} value={renameForm.name} onChange={(e) => setRenameForm({ ...renameForm, name: e.target.value })} /></label>
            <label className="block text-sm">Description<textarea className={cn('mt-1 w-full rounded-md border px-2 py-1.5', TAP_MD)} rows={2} value={renameForm.description} onChange={(e) => setRenameForm({ ...renameForm, description: e.target.value })} /></label>
            <div className="flex justify-end gap-2 pt-1">
              <button onClick={() => setRenameOpen(false)} className={cn('rounded-md border px-3 py-1.5 text-sm', TAP_MD)}>Cancel</button>
              <button onClick={submitRename} disabled={pending || !renameForm.name.trim()} className={cn('rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50', TAP_MD)}>{pending ? 'Saving…' : 'Save'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
