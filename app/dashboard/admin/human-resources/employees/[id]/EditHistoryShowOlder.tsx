'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import type { EditHistoryCursor, EditHistoryEntry } from '@/lib/employees/edit-history-pure'
import EditHistoryEntryList from './EditHistoryEntryList'
import { loadOlderEmployeeEditHistory } from './edit-history-actions'

/**
 * Pages the Edit history on demand. mode "older": the next page of the default list (cursor from the server render).
 * mode "bookkeeping": the system-stamp-only entries (training-sync time, account-links version...), hidden by default;
 * the first click loads their first page, further clicks page on. Appended entries are plain data from the gated server action.
 */
export default function EditHistoryShowOlder({
  employeeId,
  mode,
  cursor: initialCursor,
}: {
  employeeId: string
  mode: 'older' | 'bookkeeping'
  cursor: EditHistoryCursor | null
}) {
  const bookkeeping = mode === 'bookkeeping'
  const [entries, setEntries] = useState<EditHistoryEntry[]>([])
  const [cursor, setCursor] = useState<EditHistoryCursor | null>(initialCursor)
  const [started, setStarted] = useState(!bookkeeping) // "older" already has its first page on screen
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [empty, setEmpty] = useState(false)

  async function load() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await loadOlderEmployeeEditHistory(employeeId, cursor, bookkeeping)
      if ('error' in res) {
        setError(res.error)
        return
      }
      setStarted(true)
      setEntries((prev) => [...prev, ...res.entries])
      setCursor(res.nextCursor)
      if (bookkeeping && res.entries.length === 0 && entries.length === 0) setEmpty(true)
    } catch (e) {
      setError(actionFailureText(e, loadFailedText('more edit history')))
    } finally {
      setBusy(false)
    }
  }

  const more = !started || cursor !== null
  return (
    <div className={bookkeeping ? 'border-t border-border' : undefined}>
      {entries.length > 0 && <EditHistoryEntryList entries={entries} />}
      {empty && <p className="px-4 py-2 text-xs text-muted-foreground">No system bookkeeping entries.</p>}
      {error && <p role="alert" className="px-4 py-2 text-xs text-red-700">{error}</p>}
      {more && !empty && (
        <div className="px-4 py-2">
          <Button type="button" variant="ghost" size="sm" className={TAP_MD} disabled={busy} onClick={load}>
            {busy ? 'Loading…' : bookkeeping ? (started ? 'Show older system bookkeeping' : 'Show system bookkeeping') : 'Show older'}
          </Button>
        </div>
      )}
    </div>
  )
}
