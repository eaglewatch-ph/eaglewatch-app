'use client'

// Super Admin "Merge into another store": shows what will move, asks for the store to keep (same company only) and makes the admin type the
// old store's name before the Merge button works. The server action re-checks the typed name. Mounted by DetachmentRowActions only while open,
// so every opening starts with a fresh preview and an empty name box.
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { Input } from '@/components/ui/input'
import { TAP_MD } from '@/lib/ui/tap-target'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText, loadFailedText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { summarizeBlockers, type DeleteBlocker } from '@/lib/detachments/delete-guard'
import { mergeDetachment, previewDetachmentMerge } from './merge-actions'

type Preview = { state: 'loading' } | { state: 'error'; text: string } | { state: 'ready'; name: string; clientId: string | null; blockers: DeleteBlocker[] }

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  srcId: string
  srcName: string
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim()

export default function MergeDetachmentDialog({ open, onOpenChange, srcId, srcName }: Props) {
  const safeRefresh = useSafeRefresh()
  const [preview, setPreview] = useState<Preview>({ state: 'loading' })
  const [dstId, setDstId] = useState('')
  const [typed, setTyped] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    previewDetachmentMerge(srcId).then(
      (r) => {
        if (cancelled) return
        setPreview(r.ok ? { state: 'ready', name: r.data.name, clientId: r.data.clientId, blockers: r.data.blockers } : { state: 'error', text: r.error })
      },
      (e: unknown) => {
        if (cancelled || isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'detachments:merge-preview')
        setPreview({ state: 'error', text: actionFailureText(e, loadFailedText('this store’s records')) })
      },
    )
    return () => { cancelled = true }
  }, [srcId])

  // Same company only, and never the old store itself. Stable identity: the picker re-runs its search when this changes.
  const clientId = preview.state === 'ready' ? preview.clientId : null
  const searchOpts = useMemo(() => ({ clientId: clientId ?? undefined, excludeIds: [srcId] }), [clientId, srcId])

  // The name to type is the one the preview just read (a rename in another tab changes it); whitespace runs collapse, as the page shows them.
  const name = collapse(preview.state === 'ready' && preview.name.trim() !== '' ? preview.name : srcName)
  const nameMatches = name !== '' && collapse(typed) === name
  const canConfirm = preview.state === 'ready' && dstId !== '' && nameMatches

  async function run() {
    if (!canConfirm || pending) return
    setPending(true); setError(null)
    try {
      const r = await mergeDetachment({ srcId, dstId, confirmName: typed })
      // mergeDetachment revalidates nothing: the ok path repaints below; every other result owes the refresh of an earlier rejection.
      const refreshOwed = noteServerReached()
      if (r.ok) {
        toast.success(`Merged “${name}” into “${r.data.keptName}”`)
        onOpenChange(false)
        void safeRefresh()
        return
      }
      if (!r.ok && r.mayBeDone) {
        // The reply was lost and the merge may have landed: close, say so, and refresh once so the list shows the truth (no blind retry).
        toast.error(r.error)
        onOpenChange(false)
        void safeRefresh()
        return
      }
      setError(r.error) // the refusal is in plain English; the dialog stays open so the admin can fix the pick and try again
      if (refreshOwed) void safeRefresh()
    } catch (e) {
      if (isNextRedirect(e)) return // navigating away — no toast
      addBreadcrumbLazy('action.rejected', 'detachments:merge')
      // The call itself rejected: the merge may have landed with only the response lost. Close, say so, and refresh once so the list shows the truth.
      toast.error(actionFailureText(e, maybeDoneText('Merge', 'done')))
      onOpenChange(false)
      if (!isSignedOutRejection(e)) await safeRefresh()
    } finally {
      setPending(false)
    }
  }

  return (
    <ConfirmActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Merge “${name}” into another store?`}
      description={
        <span className="block space-y-2">
          <span className="block">
            Records linked to “{name}” move to the store you keep, except where the store you keep already has its own (its Security Assistant, guard slots and
            inspection settings): those stay, and the old store’s are dropped. Some of the old store’s settings and history (for example its DAR hours history and
            its own claims) are dropped too and kept only in the merge record. Then “{name}” is removed. This can’t be undone from the app.
          </span>
          {preview.state === 'ready' && preview.clientId === null && (
            <span className="block">This store has no company, so it can only be merged into another store that has no company.</span>
          )}
          {preview.state === 'loading' && <span className="block text-muted-foreground">Checking what will move…</span>}
          {preview.state === 'error' && <span role="alert" className="block text-red-700">{preview.text}</span>}
          {preview.state === 'ready' && (
            <span className="block">
              {preview.blockers.length > 0
                ? <>Linked records: {summarizeBlockers(preview.blockers, 8)}.</>
                : <>This store has no linked records.</>}
            </span>
          )}
        </span>
      }
      confirmLabel="Merge"
      confirmVariant="destructive"
      pendingLabel="Merging…"
      pending={pending}
      confirmDisabled={!canConfirm}
      hasDropdown
      onConfirm={() => void run()}
    >
      <div className="space-y-3 text-sm">
        <div>
          <div className="block text-xs font-medium text-foreground mb-1">Store to keep</div>
          <div>
            <DetachmentPicker
              name="keptDetachmentId"
              placeholder="Search the store to keep…"
              searchOpts={searchOpts}
              onChange={(d) => setDstId(d?.id ?? '')}
              disabled={preview.state !== 'ready' || pending}
            />
          </div>
        </div>
        <div>
          <label className="block text-xs font-medium text-foreground mb-1" htmlFor="merge-confirm-name">Type the old store’s name to confirm: <span className="font-semibold">{name}</span></label>
          <Input
            id="merge-confirm-name"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            className={TAP_MD}
            disabled={pending}
          />
        </div>
        {error && <p role="alert" className="text-red-700">{error}</p>}
      </div>
    </ConfirmActionDialog>
  )
}
