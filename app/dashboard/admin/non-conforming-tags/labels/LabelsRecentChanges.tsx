'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { RecentChangesDialog } from '@/components/managed-combobox/RecentChangesDialog'
import { undoMessage } from '@/lib/option-lists/undo-format'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { undoNctLabelChange, fetchNctLabelChanges } from '../actions'
import { NCT_HISTORY_DESCRIPTION } from '../label-errors'

const UNDO_FAILED = 'Couldn’t undo — try again.'

/**
 * The Labels page's Recent changes: the same history and Undo as the tag form's picker, for admins who manage labels
 * here. After an undo the page repaints with the safe refresh (not a full reload, so the toast survives); the table
 * renders its `rows` prop directly, so the restored label shows up.
 */
export default function LabelsRecentChanges() {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)

  async function undo(changeId: number): Promise<boolean> {
    let r: Awaited<ReturnType<typeof undoNctLabelChange>>
    try {
      r = await undoNctLabelChange(changeId)
    } catch {
      // Server actions REJECT on a stale deploy or a network drop; an uncaught throw would reach the error boundary.
      toast.error(UNDO_FAILED)
      return false
    }
    if (!r.ok) {
      toast.error(r.error)
      return false
    }
    toast.success(undoMessage(r))
    // Awaited: the dialog holds its actions (the undo is still "working") until the probed repaint is decided.
    await safeRefresh()
    return true
  }

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)} className={TAP_MD}>
        Recent changes
      </Button>
      <RecentChangesDialog
        open={open}
        onOpenChange={setOpen}
        title="Recent changes to labels"
        description={NCT_HISTORY_DESCRIPTION}
        fetchChanges={fetchNctLabelChanges}
        undo={undo}
      />
    </>
  )
}
