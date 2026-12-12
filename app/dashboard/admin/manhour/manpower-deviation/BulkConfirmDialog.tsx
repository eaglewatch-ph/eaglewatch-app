// app/dashboard/admin/manhour/manpower-deviation/BulkConfirmDialog.tsx
//
// Shared confirm dialog for bulk Approve/Deny + single-row dashboard actions.
// Built on shadcn Dialog → Radix Portal, focus trap, body scroll lock,
// Escape-to-close, focus restore. Three modes:
//   - small:  ≤5 items, simple confirm
//   - large:  >5 items, type-the-count gate (GitHub repo-delete pattern)
//   - single: dashboard urgent-list inline action (count=1, shows row label)

'use client'

import { useEffect, useRef, useState } from 'react'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { TAP_MD } from '@/lib/ui/tap-target'

type Action = 'approve' | 'deny'
type Mode = 'small' | 'large' | 'single'

type Props = {
  open: boolean
  mode: Mode
  count: number               // for small/large; always 1 for single
  action: Action
  sharedNote: string          // pre-entered by the consumer, displayed read-only
  singleLabel?: string        // required when mode='single'
  /** Called on confirm. In single mode the inline note is forwarded so the
   *  caller can attach it to the underlying review/bulk-review action. */
  onConfirm: (note: string) => void
  onClose:   () => void
}

const ACTION_LABEL: Record<Action, string> = {
  approve: 'Approve',
  deny:    'Deny',
}

export default function BulkConfirmDialog(props: Props) {
  const [typed, setTyped] = useState('')
  // Inline note for single-mode confirms. Required on deny, optional on
  // approve. The bulk modes (small/large) get their note from the shell's
  // shared-note prompt step before this dialog opens.
  const [singleNote, setSingleNote] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  // Reset state whenever the dialog re-opens or count changes.
  useEffect(() => {
    if (props.open) {
      setTyped('')
      setSingleNote('')
    }
  }, [props.open, props.count])

  const verb = ACTION_LABEL[props.action]
  const isApprove  = props.action === 'approve'
  const isSingle   = props.mode === 'single'
  // 'single' is now actually 'inline-note' — count can be > 1 when the
  // dashboard urgent list submits a selection that doesn't go through the
  // shell's shared-note prompt. Title adapts.
  const title =
    isSingle && props.count === 1
      ? `Confirm ${verb} this ${props.singleLabel ?? 'item'}?`
      : isSingle
        ? `Confirm ${verb} ${props.count} selected item${props.count === 1 ? '' : 's'}?`
        : `Confirm ${verb} ${props.count} item${props.count === 1 ? '' : 's'}?`

  // Deny in single mode requires a reviewer note (mirrors ApproveDenyButtons'
  // contract). Approve note is optional — empty string is fine.
  const singleNoteOk = isSingle && !isApprove ? singleNote.trim().length > 0 : true
  const canConfirm =
    (props.mode !== 'large' || typed.trim() === String(props.count)) && singleNoteOk

  function handleConfirm() {
    if (!canConfirm) {
      if (isSingle && !isApprove && !singleNote.trim()) textareaRef.current?.focus()
      return
    }
    const note = isSingle ? singleNote.trim() : props.sharedNote
    setTyped('')
    setSingleNote('')
    props.onConfirm(note)
  }

  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!next) { setTyped(''); setSingleNote(''); props.onClose() } }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {!isSingle && props.sharedNote && (
            <DialogDescription>
              <span className="text-gray-500">Shared note: </span>{props.sharedNote}
            </DialogDescription>
          )}
        </DialogHeader>

        {props.mode === 'large' && (
          <div className="space-y-1.5">
            <label htmlFor="bulk-typed-count" className="text-sm font-medium">
              Type <strong>{props.count}</strong> to confirm
            </label>
            <Input
              id="bulk-typed-count"
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={`Type ${props.count} to confirm`}
              autoFocus
              inputMode="numeric"
              className={TAP_MD}
            />
          </div>
        )}

        {isSingle && (
          <div className="space-y-1.5">
            <label htmlFor="single-review-note" className="text-sm font-medium">
              Reviewer note {isApprove ? <span className="text-muted-foreground font-normal">(optional)</span> : <span className="text-destructive font-normal">(required)</span>}
            </label>
            <Textarea
              ref={textareaRef}
              id="single-review-note"
              value={singleNote}
              onChange={(e) => setSingleNote(e.target.value)}
              placeholder={isApprove ? 'Optional context for the approval' : 'Reason for the denial (required)'}
              rows={3}
              aria-invalid={!isApprove && singleNote.trim().length === 0 ? true : undefined}
              autoFocus
            />
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => { setTyped(''); setSingleNote(''); props.onClose() }}
            className={TAP_MD}
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={handleConfirm}
            disabled={!canConfirm}
            variant={isApprove ? 'success' : 'destructive'}
            className={TAP_MD}
          >
            Confirm {verb}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
