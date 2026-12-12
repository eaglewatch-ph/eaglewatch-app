'use client'
import { toast } from 'sonner'
import { undoDetachmentStatusChange } from './bulk-actions'

/** Success toast with an Undo that replays the DB-recorded batch; reports a partial/failed undo honestly. */
export function showStatusChangedToast(message: string, undoToken: string | null, onDone: () => void): void {
  toast.success(message, undoToken ? {
    duration: 10000,
    action: {
      label: 'Undo',
      onClick: () => {
        void undoDetachmentStatusChange(undoToken).then((r) => {
          if (r.ok) (r.skipped > 0 ? toast.warning : toast.success)(r.message)
          else toast.error(r.error)
          onDone()
        }).catch(() => toast.error('Undo failed. Try again.'))
      },
    },
  } : undefined)
}
