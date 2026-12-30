'use client'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import type { TrainingCurriculum } from '@/types/training'
import { createCurriculum, updateCurriculum } from './actions'
import { normalizeTitle } from '@/lib/training/normalize-title'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { Textarea } from '@/components/ui/textarea'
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

  // Picking another curriculum: until its page arrives the controls below still write to the loaded one, so the picker
  // keeps naming it. The status says which one is loading, and Rename is off.
  const [loading, startLoading] = useTransition()
  const [picked, setPicked] = useState(selectedId)

  function select(id: string) {
    setPicked(id)
    startLoading(() => router.push(`/dashboard/admin/training?curriculum=${id}`))
  }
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
  const newButton = canEdit && (
    <Button type="button" variant="outline" className={TAP_MD} onClick={() => setOpen(true)}>New curriculum</Button>
  )
  return (
    <>
      {/* With no curriculum at all there is nothing to pick: only the button (the page's empty state holds it). */}
      {curricula.length === 0 ? newButton : (
        <Panel>
          <div className="space-y-2">
            <Label htmlFor="curriculum-picker">Curriculum</Label>
            {/* flex-wrap + max-w-full: on a phone the long curriculum names plus both buttons ran
                150px past the screen and put the whole Training page into horizontal scroll. */}
            <div className="flex flex-wrap items-center gap-2">
              <select id="curriculum-picker" value={selectedId} onChange={(e) => select(e.target.value)}
                className={cn('max-w-full min-w-0 rounded-md border border-input bg-background px-2 text-base md:text-sm', TAP_SELECT_MD)}>
                {curricula.map((c) => <option key={c.id} value={c.id}>{c.name}{c.is_default ? ' (default)' : ''}{c.show_to_all ? ' — shown to all' : ''}{c.active ? '' : ' — inactive'}</option>)}
              </select>
              {canEdit && <Button type="button" variant="outline" className={TAP_MD} onClick={openRename} disabled={!selected || loading}>Rename</Button>}
              {newButton}
              {loading && (
                <span role="status" className="min-w-0 break-words text-sm text-muted-foreground">
                  Loading {curricula.find((c) => c.id === picked)?.name}…
                </span>
              )}
            </div>
            {selected && (selected.show_to_all || !selected.active) && (
              <div className="flex flex-wrap items-center gap-2">
                {selected.show_to_all && <StatusChip tone="info">Shown to all guards</StatusChip>}
                {!selected.active && <StatusChip tone="neutral">Inactive</StatusChip>}
              </div>
            )}
            {selected?.description && <p className="break-words text-sm text-muted-foreground">{selected.description}</p>}
          </div>
        </Panel>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md" aria-describedby={undefined}>
          <DialogHeader><DialogTitle>New curriculum</DialogTitle></DialogHeader>
          <div className="space-y-3">
            {err && <p role="alert" className="text-sm text-danger-fg">{err}</p>}
            <div className="space-y-1">
              <Label htmlFor="c-name">Name</Label>
              <Input id="c-name" className={TAP_MD} value={form.name} onChange={(e) => { setForm({ ...form, name: e.target.value }); setLastRejected(false) }} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="c-key">Short code</Label>
              <Input id="c-key" aria-describedby="c-key-hint" className={cn('font-mono', TAP_MD)} value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value })} placeholder="foot_locker" />
              <p id="c-key-hint" className="text-xs text-muted-foreground">Letters, numbers and _ only. It can&apos;t be changed later.</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="c-applies">Applies to</Label>
              <select id="c-applies" className={cn('w-full rounded-md border border-input bg-background px-2 text-base md:text-sm', TAP_SELECT_MD)} value={form.appliesTo} onChange={(e) => setForm({ ...form, appliesTo: e.target.value })}>
                <option value="client">Client track</option>
                <option value="detachment">Detachment / post track</option>
                <option value="new_guard">General onboarding</option>
              </select>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <Checkbox id="c-show-all" aria-describedby="c-show-all-hint" className={TAP_SLOP_FIXED_MD} checked={form.showToAll}
                  onCheckedChange={(c) => setForm({ ...form, showToAll: c === true })} />
                <Label htmlFor="c-show-all" className={TAP_MD}>Show to all guards (optional track)</Label>
              </div>
              <p id="c-show-all-hint" className="text-xs text-muted-foreground">Renders in every guard&apos;s portal as an optional track — not assigned per detachment, not a completion requirement.</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="c-description">Description</Label>
              <Textarea id="c-description" className={TAP_MD} rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" className={TAP_MD} onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="button" className={TAP_MD} onClick={submit} disabled={pending}>{pending ? 'Creating…' : 'Create'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md" aria-describedby={undefined}>
          <DialogHeader><DialogTitle>Rename curriculum</DialogTitle></DialogHeader>
          <div className="space-y-3">
            {renameErr && <p role="alert" className="text-sm text-danger-fg">{renameErr}</p>}
            <div className="space-y-1">
              <Label htmlFor="c-rename-name">Name</Label>
              <Input id="c-rename-name" autoFocus className={TAP_MD} value={renameForm.name} onChange={(e) => setRenameForm({ ...renameForm, name: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="c-rename-description">Description</Label>
              <Textarea id="c-rename-description" className={TAP_MD} rows={2} value={renameForm.description} onChange={(e) => setRenameForm({ ...renameForm, description: e.target.value })} />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" className={TAP_MD} onClick={() => setRenameOpen(false)}>Cancel</Button>
            <Button type="button" className={TAP_MD} onClick={submitRename} disabled={pending || !renameForm.name.trim()}>{pending ? 'Saving…' : 'Save'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
