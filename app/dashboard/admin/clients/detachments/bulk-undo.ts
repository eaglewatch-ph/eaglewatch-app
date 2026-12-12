import { toast } from 'sonner'
import { undoBulkSetDetachmentMinYears, undoDetachmentStatusChange } from './bulk-actions'

/**
 * The Detachments bulk bar's single shared Undo (the shell only hands back a token). Min-years tokens are
 * self-describing ({__kind:'min_years'}); every other token is a status batch. A status undo can restore
 * only part of the batch (stores changed since are skipped), so the toast says how many of each.
 */
export async function runBulkUndo(token: string, refresh: () => void): Promise<void> {
  let isMinYears = false
  try {
    isMinYears = (JSON.parse(token) as { __kind?: string } | null)?.__kind === 'min_years'
  } catch { /* not JSON-object-shaped → a status undo token */ }
  try {
    if (isMinYears) {
      const r = await undoBulkSetDetachmentMinYears(token)
      if (r.ok) toast.success('Minimum experience restored.')
      else toast.error(r.error ?? 'Undo failed. Try again.')
    } else {
      const r = await undoDetachmentStatusChange(token)
      if (r.ok) (r.skipped > 0 ? toast.warning : toast.success)(r.message)
      else toast.error(r.error)
    }
  } catch {
    toast.error('Undo failed. Try again.')
  }
  refresh()
}
