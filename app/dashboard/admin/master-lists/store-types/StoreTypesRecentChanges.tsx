'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { RecentChangesDialog } from '@/components/managed-combobox/RecentChangesDialog'
import { undoMessage } from '@/lib/option-lists/undo-format'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { undoStoreTypeChange, fetchStoreTypeChanges } from './actions'
import { STORE_TYPE_HISTORY_DESCRIPTION } from './store-type-errors'

const UNDO_FAILED = 'Couldn’t undo — try again.'

/**
 * The Store Types page's Recent changes: the same history and Undo as the store form's picker, for admins who manage
 * store types here. After an undo the page repaints with a probed safe refresh (not a full reload, so the toast survives);
 * the table renders its `initialData` prop directly, so the restored type shows up.
 */
export default function StoreTypesRecentChanges() {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)

  async function undo(changeId: number): Promise<boolean> {
    let r: Awaited<ReturnType<typeof undoStoreTypeChange>>
    try {
      r = await undoStoreTypeChange(changeId)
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
    void safeRefresh()
    return true
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`inline-flex shrink-0 items-center rounded-md border border-gray-300 bg-white px-3 text-sm text-gray-700 hover:bg-gray-50 ${TAP_MD}`}
      >
        Recent changes
      </button>
      <RecentChangesDialog
        open={open}
        onOpenChange={setOpen}
        title="Recent changes to store types"
        description={STORE_TYPE_HISTORY_DESCRIPTION}
        fetchChanges={fetchStoreTypeChanges}
        undo={undo}
      />
    </>
  )
}
