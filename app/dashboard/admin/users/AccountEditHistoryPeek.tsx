'use client'

import { useState } from 'react'
import Link from 'next/link'
import { loadAccountEditHistory } from './account-edit-history-actions'
import EditHistoryEntryList, { employeeEditHistoryHref } from '@/app/dashboard/admin/human-resources/employees/[id]/EditHistoryEntryList'
import { EDIT_HISTORY_STARTED_TEXT, type AccountEditHistoryEntry, type EditHistoryCursor } from '@/lib/employees/edit-history-pure'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type LinkedEmployeeLink = { id: string; name: string | null }

/**
 * The employee edit history of one account, in the Manage Users sheet (#3136): a link to the history of each employee the account is linked
 * to, and the collapsible "Edits made by this account" (lazy-loaded the first time it is opened, like the Activity log). Rendered only for a
 * viewer who may read the edit history; the server action re-checks that on every call, so this flag decides what is shown, not what is allowed.
 */
export default function AccountEditHistoryPeek({ userId, linkedEmployees }: { userId: string; linkedEmployees: readonly LinkedEmployeeLink[] }) {
  const [open, setOpen] = useState(false)
  const [entries, setEntries] = useState<AccountEditHistoryEntry[]>([])
  const [cursor, setCursor] = useState<EditHistoryCursor | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  // A failed read is its own state: never the empty text.
  const [error, setError] = useState<string | null>(null)

  async function load(from: EditHistoryCursor | null) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await loadAccountEditHistory(userId, from)
      if ('error' in res) {
        setError(res.error)
        return
      }
      setEntries((prev) => [...prev, ...res.entries])
      setCursor(res.nextCursor)
      setLoaded(true)
    } catch (e) {
      setError(actionFailureText(e, loadFailedText('the edits made by this account')))
    } finally {
      setBusy(false)
    }
  }

  function toggle() {
    const next = !open
    setOpen(next)
    if (next && !loaded) void load(null)
  }

  return (
    <>
      {linkedEmployees.length > 0 && (
        <ul className="space-y-1 text-xs">
          {linkedEmployees.map((emp) => (
            <li key={emp.id}>
              <Link href={employeeEditHistoryHref(emp.id)} className={cn(TAP_MD, 'inline-flex items-center font-medium text-link hover:underline')}>
                {linkedEmployees.length > 1 && emp.name ? `View edit history of ${emp.name} →` : 'View employee edit history →'}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <section>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className={cn(TAP_MD, 'flex w-full items-center justify-between text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2 hover:text-foreground')}
        >
          <span>Edits made by this account</span>
          <span className="text-muted-foreground">{open ? '▾' : '▸'}</span>
        </button>
        {open && (
          <div className="space-y-2">
            {!loaded && busy ? (
              <p className="text-xs text-muted-foreground">Loading…</p>
            ) : (
              <>
                {loaded && entries.length === 0 && <p className="text-xs text-muted-foreground">{`No employee edits recorded for this account (history started ${EDIT_HISTORY_STARTED_TEXT}).`}</p>}
                {entries.length > 0 && (
                  <div className="rounded-md border border-border bg-muted">
                    <EditHistoryEntryList entries={entries} />
                  </div>
                )}
                {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
                {/* A failed first load offers a retry; a loaded list pages on. */}
                {(cursor !== null || (!loaded && error)) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void load(cursor)}
                    className={cn(TAP_MD, 'text-xs font-medium text-link hover:underline disabled:opacity-50')}
                  >
                    {busy ? 'Loading…' : loaded ? 'Show older' : 'Try again'}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </section>
    </>
  )
}
