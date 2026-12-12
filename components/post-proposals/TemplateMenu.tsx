'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'
import { getCloneOptions, saveAsTemplate } from '@/lib/post-proposals/actions'

export function TemplateMenu({ proposalId, updatedAt, disabled, detachmentId, onApply, onOpenChange }: {
  proposalId: string | null; updatedAt: string | null; disabled: boolean; detachmentId: string
  onApply: () => void; onOpenChange: (open: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [scope, setScope] = useState<'organization' | 'site' | null>(null)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setScope(null)
    getCloneOptions(detachmentId).then(result => { if (!cancelled) setScope(result.templateScope) })
      .catch((e) => { if (!cancelled) setError(actionFailureText(e, 'Could not check template availability. Close and try again.')) })
    return () => { cancelled = true }
  }, [open, detachmentId])
  function changeOpen(value: boolean) {
    if (busy) return
    setOpen(value); onOpenChange(value); setError(null); setName('')
  }
  async function save() {
    if (!proposalId || !updatedAt) return
    setBusy(true); setError(null)
    try {
      const result = await saveAsTemplate(proposalId, name, updatedAt)
      if (!result.ok) { setError(result.error); return }
      toast.success('Template saved.'); setOpen(false); onOpenChange(false); setName('')
    } catch (e) { setError(actionFailureText(e, 'Could not save the template. Please try again.')) }
    finally { setBusy(false) }
  }
  return <>
    <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={disabled} onClick={onApply}>Apply template</Button>
    <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={disabled || !proposalId} onClick={() => changeOpen(true)}>Save as template</Button>
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save as template</DialogTitle>
          <DialogDescription>Save the posts changed or added in this proposal. Deactivations are excluded. {scope === 'organization' ? 'Available organization-wide.' : scope === 'site' ? 'Available to supervisors assigned to this site.' : 'Checking template availability…'}</DialogDescription>
        </DialogHeader>
        <label className="space-y-1 text-sm"><span>Template name</span><Input className={TAP_MD} value={name} maxLength={100} disabled={busy} onChange={event => setName(event.target.value)} /></label>
        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => changeOpen(false)}>Cancel</Button>
          <Button type="button" className={TAP_MD} disabled={busy || !name.trim() || !scope} onClick={save}>{busy ? 'Saving…' : 'Save template'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
