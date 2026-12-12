'use client'

import { useEffect, useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { getCloneOptions, previewProposalClone, cloneIntoDraft, applyTemplate } from '@/lib/post-proposals/actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import type { CloneTargetVersion } from '@/lib/post-proposals/clone'
import type { ProposalItem } from '@/lib/post-proposals/types'

type SavedClone = { proposalId: string; updatedAt: string; items: ProposalItem[] }
export function CloneFromDetachmentDialog({ open, onOpenChange, detachmentId, version, kind = 'detachment', onSaved }: {
  open: boolean; onOpenChange: (open: boolean) => void; detachmentId: string; version: CloneTargetVersion
  kind?: 'detachment' | 'template'; onSaved: (saved: SavedClone) => void
}) {
  const [options, setOptions] = useState<{ id: string; name: string }[]>([])
  const [selected, setSelected] = useState('')
  const [preview, setPreview] = useState<{ added: ProposalItem[]; changes: string[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setSelected(''); setPreview(null); setError(null); setOptions([]); setBusy(true)
    getCloneOptions(detachmentId).then(result => {
      if (!cancelled) setOptions(kind === 'detachment' ? result.detachments : result.templates.map(row => ({
        id: row.id, name: `${row.name} (${row.detachmentId ? 'site template' : 'organization template'})`,
      })))
    }).catch((e) => { if (!cancelled) setError(actionFailureText(e, 'Could not load sources. Close and try again.')) })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [open, detachmentId, kind])

  async function handlePreview() {
    setBusy(true); setError(null)
    try {
      const result = await previewProposalClone(detachmentId, { kind, id: selected }, version)
      if (result.ok) setPreview(result.data)
      else setError(result.error)
    } catch (e) { setError(actionFailureText(e, 'Could not preview these posts. Please try again.')) }
    finally { setBusy(false) }
  }
  async function handleAccept() {
    setBusy(true); setError(null)
    try {
      const result = kind === 'detachment'
        ? await cloneIntoDraft(detachmentId, selected, version)
        : await applyTemplate(detachmentId, selected, version)
      if (!result.ok) { setError(result.error); return }
      onSaved(result.data); onOpenChange(false)
    } catch (e) { setError(actionFailureText(e, 'Could not add these posts. Please try again.')) }
    finally { setBusy(false) }
  }
  return <Dialog open={open} onOpenChange={value => { if (!busy) onOpenChange(value) }}>
    <DialogContent className="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{kind === 'detachment' ? 'Clone from detachment' : 'Apply template'}</DialogTitle>
        <DialogDescription>Preview posts, then append them to your saved draft. Existing draft changes are kept.</DialogDescription>
      </DialogHeader>
      <label className="space-y-1 text-sm">
        <span>{kind === 'detachment' ? 'Source detachment' : 'Template'}</span>
        <select className={`${TAP_SELECT_MD} w-full rounded-md border px-3`} value={selected} disabled={busy} onChange={event => { setSelected(event.target.value); setPreview(null); setError(null) }}>
          <option value="">Select a source</option>
          {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
      </label>
      {!busy && !options.length && !error && <p className="text-sm text-zinc-500">No sources available.</p>}
      {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
      {preview && <div className="max-h-72 space-y-2 overflow-y-auto text-sm">
        {preview.changes.map(change => <p key={change} className="text-amber-800">{change}</p>)}
        <ul>{preview.added.map(item => <li key={item.clientKey} className="border-b py-2">
          <strong>{item.post_code}</strong> — {item.post_name} · {item.shift_filter} · {item.days_active.length} days
          {item.area_name ? ` · ${item.area_name}` : ''}{item.command_role ? ` · ${item.command_role.toUpperCase()}` : ''}
        </li>)}</ul>
      </div>}
      <DialogFooter>
        <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button type="button" className={TAP_MD} disabled={busy || !selected} onClick={preview ? handleAccept : handlePreview}>
          {busy ? 'Loading…' : preview ? `Append ${preview.added.length} posts` : 'Preview posts'}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
