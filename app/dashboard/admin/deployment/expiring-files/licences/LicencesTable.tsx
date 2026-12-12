// app/dashboard/admin/deployment/expiring-files/licences/LicencesTable.tsx
'use client'

// The Licences tab (spec 5.2): every guard the Overview calendar counts in a License cell, as a server-paged list. The rows, total and
// params come from LicencesView (doc201_licence_due_rows); everything the SERVER reads (window, month, pending, search, sort, page,
// per_page) is written to the URL with a navigating write (h22), while row ticks are client state only (cleared when an export filter changes).
//
// Row selection feeds the two Download controls: ticked rows go as `?ids=` (max MAX_TICKED_LICENCES), no ticks = every row of the filtered
// list. Both link to the licences/pdf and licences/xlsx routes with the list's own URL filters (never the page / per_page / tab), so the
// export reads exactly the population on screen. They go through ChasePackButton (progress + a "was that really a file" check) because a
// full list is a whole-population read. The Last notice column is shown (— when a guard was never noticed).
//
// The "No licence date" window (window=nodate) lists guards who are on no calendar because the date is missing: the expiry cell says so, the
// Expiry header does not sort, the Last notice column is dropped, and there is NO Notify now (no notice can go to a guard without a date; the
// server refuses it anyway). The hint says how the date gets fixed: admins set it on the profile's Documents tab, a supervisor files the
// licence photo (the "File renewed licence photo" button stays) and HR enters the date.
//
// Notify now (canNotify): ticked guards (1..MAX_NOTIFY_NOW) get the licence notice at once, after a ConfirmActionDialog. The server action's own result
// line is painted first, then ONE useSafeRefresh repaints the Last notice column (h22 / h34). Drift (#2105): when the list changes under ticks that
// survive (a renewal filed, a page turn), listedLicenceIds says which ticked guards are no longer in the filtered list, and the selection bar offers
// to untick exactly those.

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { MAX_NOTIFY_NOW, NOTIFY_NOW_RETRY_TEXT } from '@/lib/doc201/licence-notify-summary'
import { listedLicenceIds as adminListed, notifyLicencesNow as adminNotify } from './actions'
import { listedLicenceIds as portalListed, notifyLicencesNow as portalNotify } from '@/app/dashboard/supervisors-portal/expiring-files/licences/actions'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { shouldBeOffDuty } from '@/lib/doc201/licence-duty'
import { LICENCE_PER_PAGE_OPTIONS, MAX_TICKED_LICENCES, type LicenceListParams, type LicenceRow } from '@/lib/doc201/licence-list'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { SortableTh } from '@/components/tables/SortableTh'
import { TableEmptyRow } from '@/components/tables/TableEmptyRow'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { NO_COMMANDER_LABEL } from '@/lib/doc201/detachment-commanders'
import FilterChipRow from '../FilterChipRow'
import type { FilterChip } from '../filter-params'
import { EF_TABLE_PER_PAGE_KEY, TABLE_TH } from '@/lib/ui/table-styles'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import { applyFilterOverrides } from '../filter-params'
import ChasePackButton from '../ChasePackButton'
import RenewalSubmitDialog, { type RenewalTarget } from '@/components/doc201/RenewalSubmitDialog'

/** The URL params that decide WHICH guards the list (and so an export) holds. */
const POPULATION_PARAMS = ['month', 'from', 'window', 'pending', 'detachment', 'q'] as const
/** The URL params an export carries: the population filters plus sort, never the page / per_page / tab (the routes read every row). */
const EXPORT_PARAMS = [...POPULATION_PARAMS, 'sort'] as const

const NO_PARAMS: readonly string[] = []

const WINDOW_OPTIONS = [
  { value: '', label: 'All with a licence date' },
  { value: 'expired', label: 'Expired' },
  { value: '7', label: 'Expiring within 7 days' },
  { value: '14', label: 'Expiring within 14 days' },
  { value: '30', label: 'Expiring within 30 days' },
  { value: '60', label: 'Expiring within 60 days' },
  { value: '90', label: 'Expiring within 90 days' },
]

/** The No licence date window; its label carries the guard count once known. */
const NO_DATE_VALUE = 'nodate'
const noDateOption = (count: number | null) => ({ value: NO_DATE_VALUE, label: `No licence date${count != null ? ` (${count})` : ''}` })
export const NO_DATE_HINT = 'These guards have no licence date, so no notice can be sent until a date is entered.'
export const NO_DATE_HINT_ADMIN = `${NO_DATE_HINT} Set the date on the profile's Documents tab.`
export const NO_DATE_HINT_PORTAL = `${NO_DATE_HINT} File the licence photo; HR enters the date.`

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

function monthLabel(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

function daysText(expiry: string | null, today: string): string {
  if (!expiry) return ''
  const d = diffDaysPHT(today, expiry)
  if (d === 0) return 'today'
  return d > 0 ? `in ${d} day${d === 1 ? '' : 's'}` : `${-d} day${d === -1 ? '' : 's'} ago`
}

function HardCopyChip({ state }: { state: string | null }) {
  if (state === 'received') {
    return <span className="inline-flex rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-800">Hard copy received</span>
  }
  if (state === 'missing' || state === 'stale') {
    return (
      <span
        className="inline-flex rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800"
        title={state === 'stale' ? 'The hard copy on file is for an older licence' : undefined}
      >
        No hard copy
      </span>
    )
  }
  return <span className="text-gray-400">—</span>
}

export default function LicencesTable({
  rows, total, today, params, downloadBase, profileBase, profileSuffix = '', carryParams = NO_PARAMS, fileRenewal = false, scope = 'admin', canNotify = false, noDateCount = null,
}: {
  rows: LicenceRow[]
  total: number
  today: string
  params: LicenceListParams
  /** The licences folder of the page's route; the PDF / Excel routes hang off it (`<downloadBase>/pdf`, `/xlsx`). */
  downloadBase: string
  /** The guard link is `<profileBase>/<employeeId><profileSuffix>`: plain strings, because a function prop cannot cross the server -> client boundary. */
  profileBase: string
  profileSuffix?: string
  /** Extra URL params the downloads carry (the supervisor portal's scope: det / dets / sup / view / client), so an export reads the population on screen. */
  carryParams?: readonly string[]
  /** The supervisor portal: a per-row "File renewed licence photo" button (the existing on-behalf renewal dialog and action). Off on the admin tab. */
  fileRenewal?: boolean
  /** Which server actions Notify now / the drift check call (plain string: a function prop cannot cross the server -> client boundary). */
  scope?: 'admin' | 'portal'
  /** Show Notify now: supervisors and edit-capable admins only (the server action re-checks). */
  canNotify?: boolean
  /** Guards with no licence date under the current filters, for the window's label; null = unknown (the read failed or this IS that window). */
  noDateCount?: number | null
}) {
  const noDate = params.noDate
  const searchParams = useSearchParams()
  const { writeParams, hrefWith } = useUrlParams()
  const padY = 'py-2'

  const pushFilter = (overrides: Record<string, string | null>) => {
    writeParams((sp) => applyFilterOverrides(sp, overrides), { push: true })
  }

  // ── Search (?q=): debounced, and a URL change from elsewhere repopulates the box (same shape as the All-records search).
  const [search, setSearch] = useState(params.q ?? '')
  const typing = useRef(false)
  useEffect(() => {
    const current = params.q ?? ''
    if (!typing.current) { setSearch(current); return }
    if (search === current) { typing.current = false; return }
    const t = setTimeout(() => { typing.current = false; pushFilter({ q: search || null }) }, 350)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, params.q])

  // ── Sort (?sort=key:dir): tri-state, asc -> desc -> default; the server sorts (the list is server-paged).
  const toggleSort = (key: string) => {
    const [cur, dir] = params.sort.split(':')
    const next = cur !== key ? `${key}:asc` : dir === 'asc' ? `${key}:desc` : null
    pushFilter({ sort: next })
  }

  // ── Row selection: client state, kept across pages (the export intersects the ids with the filtered population). A change to a
  // population filter (window, month, search, pending, detachment, the portal's scope) clears it: the ticked guards may no longer be in
  // the filtered list, and the bar would count guards the download drops. sort only orders the list and page / per_page only slice it, so
  // they keep the ticks (sort still travels in the export URL).
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const filterKey = [...POPULATION_PARAMS, ...carryParams].map((k) => `${k}=${searchParams.get(k) ?? ''}`).join('&')
  const [seenFilterKey, setSeenFilterKey] = useState(filterKey)
  if (seenFilterKey !== filterKey) {
    setSeenFilterKey(filterKey)
    setTicked(new Set())
  }
  const pageIds = rows.map((r) => r.employeeId)
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => ticked.has(id))
  const toggleOne = (id: string) => setTicked((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const toggleAllOnPage = () => setTicked((prev) => {
    const n = new Set(prev)
    if (allOnPage) pageIds.forEach((id) => n.delete(id))
    else pageIds.forEach((id) => n.add(id))
    return n
  })
  const tickedCount = ticked.size
  const tooMany = tickedCount > MAX_TICKED_LICENCES

  // ── Notify now.
  const safeRefresh = useSafeRefresh()
  const notifyBlocked = tickedCount === 0 ? 'Tick the guards to notify.'
    : tickedCount > MAX_NOTIFY_NOW ? `Notify at most ${MAX_NOTIFY_NOW} guards at a time (${tickedCount} ticked).` : null
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [notifyBusy, setNotifyBusy] = useState(false)
  const notifyInFlight = useRef(false)
  const [notifyNote, setNotifyNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const urlParams = (keys: readonly string[]) => {
    const o: Record<string, string | undefined> = {}
    for (const k of keys) { const v = searchParams.get(k); if (v) o[k] = v }
    return o
  }
  async function runNotify() {
    if (notifyInFlight.current) return
    notifyInFlight.current = true
    setNotifyBusy(true)
    setNotifyNote(null)
    try {
      const ids = [...ticked]
      const res = scope === 'portal' ? await portalNotify(urlParams(carryParams), ids) : await adminNotify(ids)
      const owed = noteServerReached()
      if ('error' in res) {
        setNotifyNote({ tone: 'error', text: res.error })
        if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      } else {
        setNotifyNote({ tone: 'ok', text: res.data.summary }) // paint from the action result (h22), then ONE refresh for the Last notice column
        void safeRefresh()
      }
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'licences:notify-now')
      setNotifyNote({ tone: 'error', text: actionFailureText(e, NOTIFY_NOW_RETRY_TEXT) }) // fixed text, never the exception text (h34)
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      notifyInFlight.current = false
      setNotifyBusy(false)
      setConfirmOpen(false)
    }
  }

  // ── Drift (#2105): ticked guards that have left the filtered list since they were ticked.
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set())
  const tickedRef = useRef(ticked)
  useEffect(() => { tickedRef.current = ticked }, [ticked])
  const driftReq = useRef(0)
  const rowsKey = `${total}|${rows.map((r) => r.employeeId).join(',')}`
  useEffect(() => {
    const ids = [...tickedRef.current]
    if (ids.length === 0 || ids.length > 200) { setGone((prev) => (prev.size ? new Set() : prev)); return }
    const req = ++driftReq.current
    const params = urlParams([...EXPORT_PARAMS, ...carryParams])
    void Promise.resolve(scope === 'portal' ? portalListed(params, ids) : adminListed(params, ids)).then((res) => {
      if (req !== driftReq.current || !('ok' in res)) return
      const listed = new Set(res.data)
      setGone(new Set(ids.filter((id) => !listed.has(id))))
    }).catch(() => { /* best effort: the bar simply stays as it was */ })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-checks only when the list itself changed; ticks / params are read live
  }, [rowsKey])
  const goneTicked = [...gone].filter((id) => ticked.has(id))
  const untickGone = () => { setTicked((prev) => { const n = new Set(prev); goneTicked.forEach((id) => n.delete(id)); return n }); setGone(new Set()) }

  // ── Downloads: the list's own filters + `ids` for ticked rows.
  const exportQuery = useMemo(() => {
    const q = new URLSearchParams()
    for (const k of [...EXPORT_PARAMS, ...carryParams]) {
      const v = searchParams.get(k)
      if (v) q.set(k, v)
    }
    if (tickedCount > 0 && !tooMany) q.set('ids', [...ticked].join(','))
    return q.toString()
  }, [searchParams, ticked, tickedCount, tooMany, carryParams])
  const hrefFor = (kind: 'pdf' | 'xlsx') => `${downloadBase}/${kind}${exportQuery ? `?${exportQuery}` : ''}`
  const noRows = total === 0
  const scopeText = tickedCount > 0 ? `the ${tickedCount} ticked guard${tickedCount === 1 ? '' : 's'}` : `all ${total} guard${total === 1 ? '' : 's'} in this list`
  const downloadTitle = (what: string) => (
    noRows ? 'Nothing to download: the list is empty'
      : tooMany ? `Tick at most ${MAX_TICKED_LICENCES} guards per download (${tickedCount} ticked).`
        : `${what} of ${scopeText}`
  )

  // ── Page links and the active-filter chips.
  const lastPage = Math.max(1, Math.ceil(total / params.perPage))
  const prevHref = params.page > 1 ? hrefWith((sp) => applyFilterOverrides(sp, { page: String(params.page - 1) })) : null
  const nextHref = params.page < lastPage ? hrefWith((sp) => applyFilterOverrides(sp, { page: String(params.page + 1) })) : null
  const monthParam = searchParams.get('month')
  const month = !params.expiredOnly && searchParams.get('window') == null && monthParam && MONTH_RE.test(monthParam) ? monthParam : null
  const windowValue = noDate ? NO_DATE_VALUE : params.expiredOnly ? 'expired' : WINDOW_OPTIONS.some((o) => o.value !== '' && o.value !== 'expired' && o.value === searchParams.get('window')) ? searchParams.get('window')! : ''
  // The current month's link carries from=<today>: the cell holds only what is still ahead.
  const stillDue = !!(month && params.from && params.from > `${month}-01`)
  // In the no-date window `total` IS the population, so it labels the option, but only without a search (a search narrows it).
  const windowOptions = [...WINDOW_OPTIONS, noDateOption(noDate ? (params.q ? null : total) : noDateCount)]
  const chips: FilterChip[] = [
    ...(month ? [{ param: 'month' as const, label: `${stillDue ? 'Still due in' : 'Due in'} ${monthLabel(month)}${stillDue ? ` (from ${params.from})` : ''}` }] : []),
    ...(windowValue ? [{ param: 'window' as const, label: `Window: ${windowOptions.find((o) => o.value === windowValue)?.label ?? windowValue}` }] : []),
  ]
  const columnCount = (noDate ? 10 : 11) + (fileRenewal ? 1 : 0)
  // The size is always written to the URL (even the default), so a size picked here is also what gets remembered for the next visit.
  const changePerPage = (value: number) => pushFilter({ per_page: String(value) })
  // The automatic restore replaces the URL (no extra history entry); the tab is already explicit (?tab=licences) on this list.
  const restorePerPage = (value: number) => writeParams((sp) => applyFilterOverrides(sp, { per_page: String(value), page: searchParams.get('page') }))
  useRememberedPageSize(EF_TABLE_PER_PAGE_KEY, searchParams.has('per_page'), params.perPage, restorePerPage, { options: LICENCE_PER_PAGE_OPTIONS })
  const sortProps = (key: string) => {
    const [sortKey, dir] = params.sort.split(':')
    const active = sortKey === key
    return { active, dir: active ? (dir === 'desc' ? 'desc' as const : 'asc' as const) : null, onSort: () => toggleSort(key) }
  }
  const [renewalTarget, setRenewalTarget] = useState<RenewalTarget | null>(null)
  // The dialog runs onClose (which clears renewalTarget) before onSubmitted, so the filed guard's id is held here for the untick.
  const filedGuardId = useRef<string | null>(null)
  const openRenewal = (target: RenewalTarget) => { filedGuardId.current = target.guardId; setRenewalTarget(target) }
  // A filed renewal puts the guard in review, so it leaves the default list: untick it so "N selected" matches what the download holds.
  // With renewals in review listed (pending=1) the guard stays in the list, so it stays ticked.
  const onRenewalSubmitted = () => {
    const id = filedGuardId.current
    filedGuardId.current = null
    if (id && !params.includePending) setTicked((prev) => { if (!prev.has(id)) return prev; const n = new Set(prev); n.delete(id); return n })
  }

  const emptyText = noDate ? 'No guards without a licence date' : month
    ? `No licences expire in ${monthLabel(month)}`
    : params.expiredOnly ? 'No expired licences' : 'No licences match these filters'

  return (
    <div className="space-y-3">
      <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label htmlFor="licence-window" className="mb-1 block text-xs font-medium text-gray-500">Window</label>
          <select
            id="licence-window"
            value={windowValue}
            onChange={(e) => pushFilter({ window: e.currentTarget.value || null, month: null, from: null })}
            className={cn(TAP_SELECT_MD, 'w-full rounded-md border border-gray-300 bg-white px-3 text-base text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400 md:text-sm')}
          >
            {windowOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="licence-search" className="mb-1 block text-xs font-medium text-gray-500">Search</label>
          <input
            id="licence-search"
            type="search"
            value={search}
            onChange={(e) => { typing.current = true; setSearch(e.currentTarget.value) }}
            placeholder="Name, guard code or detachment…"
            className={cn(TAP_MD, 'w-full rounded-md border border-gray-300 bg-white px-3 text-base text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400 md:text-sm')}
          />
        </div>
        <label className={cn(TAP_MD, 'flex items-center gap-2 self-end text-sm text-gray-700')}>
          {/* tap-ok: the wrapping label is the 44px target (TAP_MD) */}
          <input
            type="checkbox"
            checked={params.includePending}
            onChange={(e) => pushFilter({ pending: e.currentTarget.checked ? '1' : null })}
          />
          Include renewals in review
        </label>
      </div>

      <FilterChipRow chips={chips} onChange={pushFilter} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-gray-500">
          {total} guard{total === 1 ? '' : 's'}
          {params.includePending ? '' : ' · renewals in review left out'}
        </span>
        <span className="flex-1" />
        <ChasePackButton
          kind="pdf"
          href={hrefFor('pdf')}
          label="Download PDF"
          title={downloadTitle('One PDF list, grouped by detachment,')}
          fallbackFilename="201-licences.pdf"
          disabled={noRows || tooMany}
          busyHint="Building the licence list. Keep this tab open."
        />
        <ChasePackButton
          kind="xlsx"
          href={hrefFor('xlsx')}
          label="Download Excel"
          title={downloadTitle('One Excel sheet')}
          fallbackFilename="201-licences.xlsx"
          disabled={noRows || tooMany}
          busyHint="Building the licence workbook. Keep this tab open."
        />
        {canNotify && !noDate && (
          <button
            type="button"
            disabled={!!notifyBlocked || notifyBusy}
            title={notifyBlocked ?? 'Send the licence notice to the ticked guards and their supervisors now'}
            onClick={() => setConfirmOpen(true)}
            className={cn(TAP_MD, 'inline-flex items-center whitespace-nowrap rounded-md border border-blue-600 bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-gray-100 disabled:text-gray-400')}
          >
            Notify now
          </button>
        )}
      </div>

      {noDate && (
        <p className="text-xs text-gray-600">{scope === 'portal' ? NO_DATE_HINT_PORTAL : NO_DATE_HINT_ADMIN}</p>
      )}

      {notifyNote && (
        <div
          role="status"
          aria-live="polite"
          className={cn('rounded-md border px-3 py-2 text-sm', notifyNote.tone === 'ok' ? 'border-green-200 bg-green-50 text-green-900' : 'border-red-200 bg-red-50 text-red-800')}
        >
          {notifyNote.text}
        </div>
      )}

      {tickedCount > 0 && (
        <div role="region" aria-label="Selected guards" className="flex flex-wrap items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900">
          <span role="status" aria-live="polite" className="font-medium">{tickedCount} selected</span>
          <span className="text-xs">The downloads above cover only the ticked guards.</span>
          {goneTicked.length > 0 && (
            <>
              <span className="text-xs font-medium text-amber-800">
                {goneTicked.length} of the ticked guards {goneTicked.length === 1 ? 'is' : 'are'} no longer listed.
              </span>
              <button type="button" onClick={untickGone} className={cn(TAP_MD, 'inline-flex items-center rounded-md px-2.5 py-1.5 text-xs font-medium text-amber-900 underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500')}>
                Untick them
              </button>
            </>
          )}
          <button type="button" onClick={() => setTicked(new Set())} className={cn(TAP_MD, 'inline-flex items-center rounded-md px-2.5 py-1.5 text-xs font-medium text-blue-800 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}>
            Clear
          </button>
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="min-w-full divide-y divide-gray-200 text-sm">
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr>
              <th scope="col" className={`${TABLE_TH} w-10`}>
                <input
                  type="checkbox"
                  aria-label="Select all rows on this page"
                  checked={allOnPage}
                  disabled={rows.length === 0}
                  onChange={toggleAllOnPage}
                  className={TAP_ICON_MD}
                />
              </th>
              <SortableTh label="Guard" {...sortProps('name')} />
              <SortableTh label="Status" {...sortProps('status')} />
              <SortableTh label="Detachment" {...sortProps('detachment')} />
              <SortableTh label="Code" {...sortProps('code')} />
              <th scope="col" className={`${TABLE_TH} text-left`}>Detachment Commander</th>
              {noDate
                ? <th scope="col" className={`${TABLE_TH} text-left`}>Licence expiry</th>
                : <SortableTh label="Licence expiry" {...sortProps('expiry')} />}
              <SortableTh label="Renewal" {...sortProps('renewal')} />
              {noDate
                ? <th scope="col" className={`${TABLE_TH} text-left`}>Hard copy</th>
                : <SortableTh label="Hard copy" {...sortProps('hard_copy')} />}
              {!noDate && <th scope="col" className={`${TABLE_TH} text-left`}>Last notice</th>}
              <th scope="col" className={`${TABLE_TH} text-left`}>Flags</th>
              {fileRenewal && <th scope="col" className={`${TABLE_TH} text-left`}>Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 ? (
              <TableEmptyRow colSpan={columnCount}>{emptyText}</TableEmptyRow>
            ) : rows.map((r) => {
              const offDuty = shouldBeOffDuty({ status: r.status, licenceExpiryDate: r.licenceExpiryDate, today })
              return (
                <tr key={r.employeeId} className={cn('hover:bg-gray-50', ticked.has(r.employeeId) && 'bg-blue-50/50')}>
                  <td className={`px-3 ${padY}`}>
                    <input
                      type="checkbox"
                      aria-label={`Select ${r.fullName}`}
                      checked={ticked.has(r.employeeId)}
                      onChange={() => toggleOne(r.employeeId)}
                      className={TAP_ICON_MD}
                    />
                  </td>
                  <td className={`px-3 ${padY}`}>
                    <Link href={`${profileBase}/${r.employeeId}${profileSuffix}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-700 hover:underline')}>{r.fullName}</Link>
                  </td>
                  <td className={`px-3 ${padY} whitespace-nowrap`}><EmployeeStatusPill status={r.status} /></td>
                  <td className={`px-3 ${padY} text-gray-700`}>{r.detachmentName ?? '—'}</td>
                  <td className={`px-3 ${padY} whitespace-nowrap text-gray-700`}>{r.guardCode ?? '—'}</td>
                  <td className={`px-3 ${padY} text-gray-700`}>{r.commanderName ?? NO_COMMANDER_LABEL}</td>
                  <td className={`px-3 ${padY} whitespace-nowrap tabular-nums text-gray-700`}>
                    {r.licenceExpiryDate ? (
                      <>
                        <PhtDate ymd={r.licenceExpiryDate} />
                        <span className="block text-xs text-gray-500">{daysText(r.licenceExpiryDate, today)}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-gray-400">—</span>
                        <span className="block text-xs text-gray-500">No date</span>
                      </>
                    )}
                  </td>
                  <td className={`px-3 ${padY}`}>
                    {r.renewalInReview ? (
                      <span className="inline-flex rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-800">Renewal in review</span>
                    ) : <span className="text-gray-400">—</span>}
                  </td>
                  <td className={`px-3 ${padY}`}><HardCopyChip state={r.hardCopyState} /></td>
                  {!noDate && (
                    <td className={`px-3 ${padY} whitespace-nowrap text-gray-700`}>
                      {r.lastNoticeAt ? <PhtDateTime value={r.lastNoticeAt} preset="medium" /> : '—'}
                    </td>
                  )}
                  <td className={`px-3 ${padY}`}>
                    <div className="flex flex-col items-start gap-1">
                      {noDate && (
                        <span className="inline-flex rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">No licence date on file</span>
                      )}
                      {offDuty && (
                        <span className="inline-flex rounded-full bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-800">Expired — should be off duty</span>
                      )}
                      {offDuty && r.renewalInReview && (
                        <span className="text-xs text-gray-600">renewal in review — waiting for HR approval</span>
                      )}
                      {r.submissionMarkerMissing && (
                        <span className="inline-flex rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">Submission pending — marker missing</span>
                      )}
                    </div>
                  </td>
                  {fileRenewal && (
                    <td className={`px-3 ${padY}`}>
                      {(() => {
                        // A submission already waiting (marker set, or marker missing) means a second one would be refused: say so instead.
                        const waiting = r.renewalInReview || r.submissionMarkerMissing
                        return (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={waiting}
                            title={waiting ? 'A renewal is already in review for this guard' : undefined}
                            onClick={() => openRenewal({ guardId: r.employeeId, guardName: r.fullName, docKey: 'lesc', currentExpiry: r.licenceExpiryDate })}
                            className={TAP_MD}
                          >
                            File renewed licence photo
                          </Button>
                        )
                      })()}
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
        <PaginationFooter
          page={params.page}
          perPage={params.perPage}
          total={total}
          prevHref={prevHref}
          nextHref={nextHref}
          perPageOptions={[...LICENCE_PER_PAGE_OPTIONS]}
          onPerPageChange={changePerPage}
        />
      </div>
      {canNotify && !noDate && (
        <ConfirmActionDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title={`Send the licence notice now to ${tickedCount} guard${tickedCount === 1 ? '' : 's'} and their supervisors?`}
          description="Each ticked guard whose licence is due gets a notice on their own account, and their supervisor (HR when the guard has no supervisor) gets one too. Guards notified in the last 24 hours, or with a renewal in review, are skipped."
          confirmLabel="Send now"
          pendingLabel="Sending…"
          pending={notifyBusy}
          onConfirm={() => { void runNotify() }}
        />
      )}
      {fileRenewal && <RenewalSubmitDialog target={renewalTarget} onClose={() => setRenewalTarget(null)} onSubmitted={onRenewalSubmitted} hardCopy={{ audience: 'supervisor', today }} />}
    </div>
  )
}
