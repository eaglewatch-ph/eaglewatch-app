// The one confirm of a bulk return: the cases, and the one note each of them gets. The note is the caller's, so closing this keeps it.
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isValidReasonText } from '@/lib/seven-day/presets'
import { NoteField } from '../DecideDialog'
import { BulkCaseList } from './BulkCaseList'
import { plural, type BulkItem } from './model'

export function BulkReturnDialog({ items, note, setNote, running, changed, error, onConfirm, onClose }: {
  items: readonly BulkItem[]
  note: string
  setNote: (v: string) => void
  running: boolean
  changed: boolean
  /** Why the last try brought nothing back. */
  error: string | null
  onConfirm: () => void
  onClose: () => void
}) {
  const days = items.reduce((n, item) => n + item.days.length, 0)
  return (
    <ConfirmActionDialog
      open
      onOpenChange={(o) => { if (!o) onClose() }}
      title={`Return ${plural(items.length, 'case')}, ${plural(days, 'day')}?`}
      description="Each case goes back to the SA. Every case gets this same note: say what is missing."
      confirmLabel={`Return ${plural(items.length, 'case')}`}
      pendingLabel="Returning…"
      pending={running}
      confirmDisabled={changed || !isValidReasonText(note)}
      onConfirm={onConfirm}
    >
      {changed && <p role="alert" className="text-sm text-danger-fg">This list changed. Close and check it again.</p>}
      {running && <p role="status" className="text-sm font-medium">Returning {plural(items.length, 'case')}. Keep this page open.</p>}
      <BulkCaseList items={items} className="max-h-[30dvh]" />
      <NoteField note={note} setNote={setNote} busy={running} label="Note (shown to the SA)" />
      {error && <p role="alert" className="text-sm text-danger-fg break-words">{error}</p>}
    </ConfirmActionDialog>
  )
}
