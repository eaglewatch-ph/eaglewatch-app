'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import ReassignDialog from '@/components/admin/bulk/ReassignDialog'
import { reassignUirs } from '../actions'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function UirReassignButton({
  id,
  canEdit = false,
}: {
  id: string
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)

  if (!canEdit) return null

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`inline-flex items-center text-xs font-medium text-gray-600 border border-gray-300 bg-white px-3 py-1.5 rounded-md hover:bg-gray-50 transition-colors ${TAP_ALWAYS}`}
      >
        Reassign
      </button>

      <ReassignDialog
        open={open}
        count={1}
        onConfirm={async (r) => {
          if (!r.detachmentId) return
          const res = await reassignUirs([id], { detachmentId: r.detachmentId })
          if (res.error) { toast.error(res.error) } else { toast.success('Reassigned'); void safeRefresh() }
          setOpen(false)
        }}
        onClose={() => setOpen(false)}
      />
    </>
  )
}
