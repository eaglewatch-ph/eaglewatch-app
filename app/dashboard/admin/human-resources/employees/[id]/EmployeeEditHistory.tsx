'use client'

import { createContext, useContext, useEffect, useState, type MutableRefObject } from 'react'
import { EDIT_HISTORY_EMPTY_TEXT, EDIT_HISTORY_ERROR_TEXT, type EditHistoryCursor, type EditHistoryEntry } from '@/lib/employees/edit-history-pure'
import EditHistoryEntryList from './EditHistoryEntryList'
import EditHistoryShowOlder from './EditHistoryShowOlder'

/**
 * Whether this profile page already served its #edit-history arrival. EmployeeProfile owns the ref (it stays mounted across tab switches and
 * is new on every navigation or reload) and provides it around the Overview tab; this panel remounts with that tab. Without a provider the
 * panel serves every mount-time ask.
 */
export const EditHistoryServedContext = createContext<MutableRefObject<boolean> | null>(null)

/**
 * The "Edit history" panel at the end of the Overview tab. Client Component only so a link to `#edit-history` can open it: the first
 * page is read by the profile page (readEmployeeEditHistory, gate included) and handed in as plain data. System-bookkeeping-only entries (stamps such as the
 * training-sync time) are not in the default list; the toggle below pages them separately.
 */
export default function EmployeeEditHistory({
  employeeId,
  page,
}: {
  employeeId: string
  page: { ok: true; entries: EditHistoryEntry[]; nextCursor: EditHistoryCursor | null } | { ok: false }
}) {
  // A link to #edit-history (Manage Users sheet) scrolls to the summary, which does not open a closed <details> by itself: open it when the
  // URL asks for it (same hash hand-off as the Previous Employment chip in EmployeeProfile). Deferred one tick so the arrival scroll has run.
  // A client-side navigation (Manage Users link) does no arrival scroll, so scroll to the summary ourselves once the hash has opened the panel
  // (as #previous-employment does in EmployeeProfile). A counter, not `open`, so a second click while already open still scrolls.
  const [open, setOpen] = useState(false)
  const [scrollAsks, setScrollAsks] = useState(0)
  const served = useContext(EditHistoryServedContext)
  useEffect(() => {
    const serve = () => {
      if (window.location.hash !== '#edit-history') return
      setOpen(true)
      setScrollAsks((n) => n + 1)
      if (served) served.current = true
    }
    // The hash stays in the URL so a reload or a copied link opens the panel again. The mount-time ask is therefore served once per arrival,
    // not once per mount: this panel remounts each time the Overview tab is re-opened while the URL still ends in #edit-history, and that
    // must not pull the page down again. EmployeeProfile's served ref remembers it until the next navigation or reload.
    const t = setTimeout(() => {
      if (!served?.current) serve()
    }, 50)
    // A link click on the already-mounted profile is a new arrival: always served.
    window.addEventListener('hashchange', serve)
    return () => {
      clearTimeout(t)
      window.removeEventListener('hashchange', serve)
    }
  }, [served])
  useEffect(() => {
    if (scrollAsks === 0) return
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    document.getElementById('edit-history')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })
  }, [scrollAsks])
  const summaryClass = 'scroll-mt-20 px-4 py-2 cursor-pointer text-sm font-medium text-muted-foreground hover:text-foreground'
  // id on the summary: the link's target is the visible header; the effect above opens the panel.
  if (!page.ok) {
    return (
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="rounded-lg border border-border bg-white">
        <summary id="edit-history" className={summaryClass}>Edit history</summary>
        <p role="alert" className="px-4 py-3 text-xs text-red-700">{EDIT_HISTORY_ERROR_TEXT}</p>
      </details>
    )
  }
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="rounded-lg border border-border bg-white">
      <summary id="edit-history" className={summaryClass}>Edit history</summary>
      {page.entries.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">{EDIT_HISTORY_EMPTY_TEXT}</p>
      ) : (
        <EditHistoryEntryList entries={page.entries} />
      )}
      {/* Keyed by the first page's boundary: an in-place refresh that shifts it must drop the old cursor and appended entries. */}
      {page.nextCursor && <EditHistoryShowOlder key={`${employeeId}:${page.nextCursor.changedAt}:${page.nextCursor.id}`} employeeId={employeeId} mode="older" cursor={page.nextCursor} />}
      <EditHistoryShowOlder employeeId={employeeId} mode="bookkeeping" cursor={null} />
    </details>
  )
}
