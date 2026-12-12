'use client'

// The bulk undo of one import's likely-duplicate links (#2387, #2398): the button, its confirm dialog and the undo run. Used for the latest import
// (inside McdoLooseDuplicates) and for each earlier import that still has links. The action takes any import id.
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { undoLooseDuplicates } from './actions'
import { useRunner } from './useRunner'

export default function LooseUndoButton({
  importId, looseLinks, canEdit, otherBusy = false, onBusyChange, onUndone,
}: {
  importId: string
  looseLinks: number
  canEdit: boolean
  /** The caller is running something else: the button waits, as before. */
  otherBusy?: boolean
  /** Lets the caller disable its own buttons while the undo runs. */
  onBusyChange?: (busy: boolean) => void
  onUndone: (undone: number) => void
}) {
  // each button owns its runner, so its busy key never blocks or is blocked by another import's button; the breadcrumb is the card's
  const { busy, run } = useRunner('The duplicate check', 'saved', 'mcdo-uir-stats:loose')
  const [open, setOpen] = useState(false)

  async function undo() {
    onBusyChange?.(true)
    try {
      const res = await run('loose-undo', () => undoLooseDuplicates(importId), (d) => `${d.undone} reports are back in the queue${d.changed ? `; ${d.changed} had changed and were left alone` : ''}${d.failed ? `; ${d.failed} could not be undone: try again` : ''}.`)
      if (res) {
        setOpen(false)
        onUndone(res.data.undone)
      }
    } finally {
      onBusyChange?.(false)
    }
  }

  if (looseLinks <= 0) return null
  return (
    <>
      <Button type="button" size="sm" variant="outline" className="mt-2" disabled={!canEdit || busy !== null || otherBusy} onClick={() => setOpen(true)}>
        {busy === 'loose-undo' ? 'Undoing…' : `Undo this import's ${looseLinks} likely-duplicate links…`}
      </Button>
      <ConfirmActionDialog
        open={open} onOpenChange={setOpen} pending={busy !== null || otherBusy} title="Undo the likely-duplicate links?" confirmLabel="Undo links" pendingLabel="Undoing…"
        description="Each report set aside by this check goes back to the send queue and will be sent as normal, unless it was changed since (those are left alone). This is not a rejection: the next check can propose the same pairs again. To reject one pair for good, clear that single report from its own page."
        onConfirm={() => void undo()}
      />
    </>
  )
}
