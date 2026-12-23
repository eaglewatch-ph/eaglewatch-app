// components/doc201/Doc201ProfilePanel.tsx
//
// Guard profile "201 Files" panel (PR3 Task 15) — the employee profile's
// 201 Files tab equivalent of the admin drill-down grid: always
// shows the guard's full 201 doc grid (even when everything is 'ok') plus a
// collapsible 201 history: renewed / newly-expired / first-recorded
// import events plus the hand edits HR made on the Documents tab. Server-renderable — GuardDocGrid and the history
// list (Doc201HistoryList, with its source filter) are the client children.

import GuardDocGrid from '@/components/doc201/GuardDocGrid'
import Doc201HistoryList from '@/components/doc201/Doc201HistoryList'
import { gridKeysForRows, type GuardDocRow } from '@/lib/doc201/portal-rows'
import { type Doc201GridKey } from '@/lib/doc201/expiry'
import type { Doc201RenewalSource } from '@/lib/doc201/renewal-events'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

export interface Doc201ProfileEvent {
  id: string
  kind: 'renewed' | 'newly_expired' | 'new_record' | 'manual_edit'
  docKey: Doc201GridKey
  oldExpiry: string | null
  newExpiry: string | null
  occurredOn: string // PHT date of created_at
  /** Where the event came from (renewalSourceOf): 'renewal' = an approved guard-submitted renewal (has a
   *  submission_id), 'hand' = a hand edit on the Documents tab, 'import' = every other event (the 201-list import
   *  path). Drives the "via renewal" label and the history list's source filter. */
  source: Doc201RenewalSource
  /** Issue date the writer knew belonged to newExpiry (employee_document_events.new_issue_date); null/absent otherwise. */
  newIssueDate?: string | null
}

export default function Doc201ProfilePanel({
  row,
  events,
  dataAsOfLabel,
  pendingKeys,
  recordsFailed = false,
}: {
  row: GuardDocRow | null
  /** The import / hand-edit history; `null` = the read failed (the panel says so, never an empty history). */
  events: Doc201ProfileEvent[] | null
  /** "Data as of Nov 3, 2026 · imported Nov 5, 2026" for the newest committed
   *  import, from lastImportDataAsOfLabel (the one basis every 201 surface
   *  shares — #1763); null before the first import. */
  dataAsOfLabel: string | null
  /** Cells flagged "Renewal pending" — keys `${guardId}:${docKey}`, built by
   *  the server parent from status==='pending' submissions ONLY (recently-
   *  rejected rows must not badge a cell as pending). Threaded straight
   *  through to GuardDocGrid. */
  pendingKeys?: readonly string[]
  /** The 201 records read failed: the grid is replaced by the load-failed alert (never "No 201 document
   *  records"), while the independently-read history below still renders. */
  recordsFailed?: boolean
}) {
  return (
    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <header className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-3 flex-wrap">
        <h2 className="text-sm font-semibold text-gray-800">Dates from HR&apos;s 201 list</h2>
        <span className="text-xs text-gray-500">
          {dataAsOfLabel
            ? `From the 201-list import · ${dataAsOfLabel}`
            : 'No 201 list imported yet'}
        </span>
      </header>

      <div className="p-4">
        {recordsFailed ? (
          <LoadFailedAlert what="the 201 files" />
        ) : !row ? (
          <p className="text-sm text-gray-400 text-center py-4">
            No 201 document records for this guard yet.
          </p>
        ) : (
          // isAdmin={false}: the grid's name link points at the guard's profile —
          // a self-link here, since this panel only renders on that page.
          <GuardDocGrid
            rows={[row]}
            emphasis="expired"
            isAdmin={false}
            docKeys={gridKeysForRows()}
            pendingKeys={pendingKeys}
            compact
          />
        )}
      </div>

      {events === null ? (
        <div className="border-t p-4">
          <LoadFailedAlert what="the 201 history" />
        </div>
      ) : (
        events.length > 0 && <Doc201HistoryList events={events} />
      )}
    </section>
  )
}
