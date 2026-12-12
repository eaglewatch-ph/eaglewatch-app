import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { EDIT_HISTORY_EMPTY_TEXT, EDIT_HISTORY_ERROR_TEXT, type LastEdit } from '@/lib/employees/edit-history-pure'

/** "Last edited by <editor> · <PHT time>" (or the empty / error text): ONE wording for the profile header and the Edit Employee
 *  heading. Plain data in, no hooks, so a server or a client tree can render it. */
export default function LastEditedLine({ lastEdit }: { lastEdit: LastEdit | null | undefined }) {
  if (lastEdit?.status === 'edited') {
    return (
      <span>
        <span className="font-semibold text-muted-foreground">Last edited by</span>{' '}
        {lastEdit.label} · <PhtDateTime value={lastEdit.at} preset="medium" />
      </span>
    )
  }
  if (lastEdit?.status === 'none') return <span>{EDIT_HISTORY_EMPTY_TEXT}</span>
  if (lastEdit?.status === 'error') return <span>{EDIT_HISTORY_ERROR_TEXT}</span>
  return null
}
