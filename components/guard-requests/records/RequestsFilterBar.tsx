'use client'

// components/guard-requests/records/RequestsFilterBar.tsx
//
// Filter bar for the portal's Requests Records-style table (Task 6) — the
// `rq_`-prefixed sibling of components/movements/records/RecordsFilterBar.tsx
// (`mv_`), sharing the SAME URL as that table on the supervisors-portal
// Movements & Requests tab (Task 9). Structural pattern copied from
// RecordsFilterBar: debounced search, selects, date inputs, and a
// prefix-aware reset that only ever touches THIS table's own prefixed keys.
//
// Deliberately no detachment select — lib/guard-requests/records-query.ts
// always scopes rows via a caller-supplied `scopeIds` allowlist (an officer's
// portfolio), never a single-detachment dropdown (see records-params.ts).
//
// Date range semantics differ from the movements bar: both startDate and
// endDate filter against the SAME `start_date` column on
// v_guard_request_queue (gte / lte respectively — see loadRequestRecords),
// not two different date columns. Labeled accordingly below.

import { useEffect, useState, useTransition } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useUrlDraft } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

interface RequestsFilterBarProps {
  /** URL param prefix — `rq_` on the portal's Requests tab. */
  paramPrefix: string
  /** The 4 request types (value, label) — pass REQUEST_TYPE_LABEL entries. */
  typeOptions: [string, string][]
  /** pending/flagged/approved/cancelled (value, label). */
  statusOptions: [string, string][]
  initial: { q: string; type: string; status: string; startDate: string; endDate: string }
}

type FilterState = { q: string; type: string; status: string; startDate: string; endDate: string }

export default function RequestsFilterBar({
  paramPrefix,
  typeOptions,
  statusOptions,
  initial,
}: RequestsFilterBarProps) {
  const searchParams = useSearchParams()
  const { writeParams, hrefWith } = useUrlParams()
  // Drives the inline "Updating…" indicator while the server re-fetches the
  // records table after any filter change (date range, search, etc.).
  const [isPending, startTransition] = useTransition()

  // Every URLSearchParams read/write/delete routes through p(k) so this
  // component only ever touches ITS OWN prefixed keys — the sibling
  // mv_-prefixed Movements table sharing the same URL is never disturbed.
  const p = (k: string) => `${paramPrefix}${k}`

  const [type, setType] = useState(initial.type)
  const [status, setStatus] = useState(initial.status)
  const [startDate, setStartDate] = useState(initial.startDate)
  const [endDate, setEndDate] = useState(initial.endDate)

  // Writes THIS table's full prefixed filter set immediately. `overrides`
  // carries whichever field triggered the write — its state/draft alone
  // would still read the old value since the setter hasn't re-rendered yet.
  function writeNow(overrides: Partial<FilterState>) {
    const next: FilterState = {
      q: overrides.q ?? qField.draft,
      type: overrides.type ?? type,
      status: overrides.status ?? status,
      startDate: overrides.startDate ?? startDate,
      endDate: overrides.endDate ?? endDate,
    }
    // Wrap in a transition so isPending tracks the server round-trip and the
    // bar can show a loading indicator instead of silently swapping rows.
    // writeParams starts from the FULL pending-aware params (not a blank
    // slate) so the sibling mv_-prefixed table's state survives untouched —
    // then only replaces this table's own prefixed keys. sort + pageSize are
    // preserved implicitly (never touched here); only this table's page
    // resets to 1.
    startTransition(() => {
      writeParams((sp) => {
        sp.delete(p('q'))
        sp.delete(p('type'))
        sp.delete(p('status'))
        sp.delete(p('startDate'))
        sp.delete(p('endDate'))
        sp.delete(p('page'))
        if (next.q) sp.set(p('q'), next.q)
        if (next.type) sp.set(p('type'), next.type)
        if (next.status) sp.set(p('status'), next.status)
        if (next.startDate) sp.set(p('startDate'), next.startDate)
        if (next.endDate) sp.set(p('endDate'), next.endDate)
      })
    })
  }

  // Name / Guard Code debounces its own commit and ignores its own echo
  // coming back down from the URL — see lib/use-url-draft.ts ("eats
  // keystrokes" bug).
  const qField = useUrlDraft(searchParams.get(p('q')) ?? '', (value) => writeNow({ q: value }), { debounceMs: 250 })

  // Sync local state when searchParams change externally (e.g. Reset link).
  // `q` is NOT looped in here — it's handled by its own useUrlDraft hook
  // above, precisely because blind adoption here is the "eats keystrokes" bug.
  useEffect(() => {
    setType(searchParams.get(p('type')) ?? '')
    setStatus(searchParams.get(p('status')) ?? '')
    setStartDate(searchParams.get(p('startDate')) ?? '')
    setEndDate(searchParams.get(p('endDate')) ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams.toString(), paramPrefix])

  // Each of these also marks qField's CURRENT draft committed before firing
  // — writeNow bundles it into the same request, so qField's own
  // echo-guard must be told that's what actually landed, or the next
  // legitimate echo mismatches it and gets wrongly adopted (see
  // lib/use-url-draft.ts on `markCommitted`).
  function changeType(v: string) {
    setType(v)
    qField.markCommitted(qField.draft)
    writeNow({ type: v })
  }

  function changeStatus(v: string) {
    setStatus(v)
    qField.markCommitted(qField.draft)
    writeNow({ status: v })
  }

  function changeStartDate(v: string) {
    setStartDate(v)
    qField.markCommitted(qField.draft)
    writeNow({ startDate: v })
  }

  function changeEndDate(v: string) {
    setEndDate(v)
    qField.markCommitted(qField.draft)
    writeNow({ endDate: v })
  }

  const hasFilters = !!(qField.draft || type || status || startDate || endDate)

  // Reset clears only THIS table's own prefixed keys (q/type/status/
  // startDate/endDate/sort/page/pageSize) — the sibling mv_-prefixed table's
  // params on the same URL are left untouched.
  function deleteOwnKeys(sp: URLSearchParams) {
    ;['q', 'type', 'status', 'startDate', 'endDate', 'sort', 'page', 'pageSize'].forEach((k) => sp.delete(p(k)))
  }
  const resetHref = hrefWith(deleteOwnKeys)

  // On a plain click, write from the latest query and empty this bar's fields: a waiting search would bring the old filters back, and
  // a search or pick whose page has not landed leaves the URL value unchanged, so nothing re-syncs. Only this bar's search box:
  // one waiting in the sibling table on the same URL must survive.
  function reset(e: { preventDefault: () => void }) {
    e.preventDefault()
    qField.markCommitted('')
    qField.setDraft('')
    setType('')
    setStatus('')
    setStartDate('')
    setEndDate('')
    startTransition(() => writeParams(deleteOwnKeys, { push: true }))
  }

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
        {/* Name / Guard Code */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">
            Name / guard code
          </label>
          <div className="relative">
            <svg
              className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z"
              />
            </svg>
            <input
              type="text"
              value={qField.draft}
              onChange={(e) => qField.setDraft(e.target.value)}
              placeholder="e.g. Pelarta or 14010"
              className={cn(
                'w-full pl-9 pr-9 py-2 text-base md:text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
                TAP_MD
              )}
            />
            {qField.draft && (
              <button
                type="button"
                onClick={() => qField.setDraft('')}
                className={cn(
                  'absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-gray-600',
                  TAP_ICON_MD
                )}
                aria-label="Clear"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>
        </div>

        {/* Request type */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Request type</label>
          <select
            value={type}
            onChange={(e) => changeType(e.target.value)}
            className={cn(
              'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white',
              TAP_SELECT_MD
            )}
          >
            <option value="">All types</option>
            {typeOptions.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>

        {/* Status */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Status</label>
          <select
            value={status}
            onChange={(e) => changeStatus(e.target.value)}
            className={cn(
              'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white',
              TAP_SELECT_MD
            )}
          >
            <option value="">All statuses</option>
            {statusOptions.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>

        {/* Date range — both ends filter the request's start_date column
            (gte / lte respectively; see loadRequestRecords). */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Start date on/after</label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => changeStartDate(e.target.value)}
              className={cn(
                'w-full border border-gray-300 rounded-md px-2 py-2 text-base md:text-sm bg-white',
                TAP_MD
              )}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Start date on/before</label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => changeEndDate(e.target.value)}
              className={cn(
                'w-full border border-gray-300 rounded-md px-2 py-2 text-base md:text-sm bg-white',
                TAP_MD
              )}
            />
          </div>
        </div>
      </div>

      {(hasFilters || isPending) && (
        <div className="mt-3 flex items-center justify-between gap-3">
          {hasFilters ? (
            <Link
              href={resetHref}
              scroll={false}
              onNavigate={reset}
              className={cn('text-sm text-gray-600 hover:text-gray-900', TAP_MD, 'block')}
            >
              Reset filters
            </Link>
          ) : (
            <span />
          )}
          {isPending && (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-1.5 text-xs text-gray-500"
            >
              <span
                aria-hidden="true"
                className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-gray-300 border-t-gray-500"
              />
              Updating…
            </span>
          )}
        </div>
      )}
    </div>
  )
}
