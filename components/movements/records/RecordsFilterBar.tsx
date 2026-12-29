'use client'

import { useEffect, useId, useState, useTransition } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { ChevronDown, ChevronUp } from 'lucide-react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { useUrlDraft } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { Button } from '@/components/ui/button'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

interface RecordsFilterBarProps {
  movementTypes: [string, string][]
  /** Review-status filter options (value, label). When omitted, no status
   *  dropdown is rendered (matches today's admin Records page, which has no
   *  status filter of its own — filtering happens per status-section). */
  statusOptions?: [string, string][]
  /** URL param prefix — e.g. `mv_` for the supervisors-portal Movements tab,
   *  which shares one URL with a sibling `rq_`-prefixed Requests table.
   *  Default '' preserves today's unprefixed admin Records params. */
  paramPrefix?: string
  /** Portal callers scope rows to the supervisor's detachments server-side —
   *  the detachment dropdown is redundant there, so it's hidden and the `det`
   *  param is never written. Default true (admin behavior unchanged). */
  showDetachment?: boolean
  initial: { q: string; det: string; type: string; status?: string; startDate: string; endDate: string; trainingGap?: boolean }
}

/** How many of this bar's filters are set — the N in the phone's "Filters (N)". The detachment filter does not count
 *  when the bar hides it (the portal scopes rows server-side). */
export function activeFilterCount(
  s: { q: string; det: string; type: string; status: string; startDate: string; endDate: string; trainingGap: boolean },
  showDetachment: boolean,
): number {
  return [s.q, showDetachment ? s.det : '', s.type, s.status, s.startDate, s.endDate].filter(Boolean).length + (s.trainingGap ? 1 : 0)
}

type FilterState = { q: string; det: string; type: string; status: string; startDate: string; endDate: string; trainingGap: boolean }

export default function RecordsFilterBar({
  movementTypes,
  statusOptions,
  paramPrefix = '',
  showDetachment = true,
  initial,
}: RecordsFilterBarProps) {
  const searchParams = useSearchParams()
  const { writeParams, hrefWith } = useUrlParams()
  // Drives the inline "Updating…" indicator while the server re-fetches the
  // records table after any filter change (date range, search, etc.).
  const [isPending, startTransition] = useTransition()

  // Every URLSearchParams read/write/delete routes through p(k) so this
  // component only ever touches ITS OWN prefixed keys — a sibling table
  // sharing the same URL (e.g. the portal's rq_-prefixed Requests table)
  // is never disturbed.
  const p = (k: string) => `${paramPrefix}${k}`

  const [det, setDet] = useState(initial.det)
  const [type, setType] = useState(initial.type)
  const [status, setStatus] = useState(initial.status ?? '')
  const [startDate, setStartDate] = useState(initial.startDate)
  const [endDate, setEndDate] = useState(initial.endDate)
  const [trainingGap, setTrainingGap] = useState(initial.trainingGap ?? false)
  // Phones: the seven fields sit behind a "Filters (N)" button; from md up they are always shown.
  const [filtersOpen, setFiltersOpen] = useState(false)
  const fieldsId = useId()

  // Writes THIS table's full prefixed filter set immediately. `overrides`
  // carries whichever field triggered the write — its state/draft alone
  // would still read the old value since the setter hasn't re-rendered yet.
  function writeNow(overrides: Partial<FilterState>) {
    const next: FilterState = {
      q: overrides.q ?? qField.draft,
      det: overrides.det ?? det,
      type: overrides.type ?? type,
      status: overrides.status ?? status,
      startDate: overrides.startDate ?? startDate,
      endDate: overrides.endDate ?? endDate,
      trainingGap: overrides.trainingGap ?? trainingGap,
    }
    // Wrap in a transition so isPending tracks the server round-trip and the
    // bar can show a loading indicator instead of silently swapping rows.
    // writeParams starts from the FULL pending-aware params (not a blank
    // slate) so a sibling prefixed table's state survives untouched — then
    // only replaces this table's own prefixed keys. sort + pageSize are
    // preserved implicitly (never touched here); only this table's page
    // resets to 1.
    startTransition(() => {
      writeParams((sp) => {
        sp.delete(p('q'))
        sp.delete(p('det'))
        sp.delete(p('type'))
        sp.delete(p('status'))
        sp.delete(p('startDate'))
        sp.delete(p('endDate'))
        sp.delete(p('trainingGap'))
        sp.delete(p('page'))
        if (next.q) sp.set(p('q'), next.q)
        if (showDetachment && next.det) sp.set(p('det'), next.det)
        if (next.type) sp.set(p('type'), next.type)
        if (next.status) sp.set(p('status'), next.status)
        if (next.startDate) sp.set(p('startDate'), next.startDate)
        if (next.endDate) sp.set(p('endDate'), next.endDate)
        if (next.trainingGap) sp.set(p('trainingGap'), '1')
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
    setDet(searchParams.get(p('det')) ?? '')
    setType(searchParams.get(p('type')) ?? '')
    setStatus(searchParams.get(p('status')) ?? '')
    setStartDate(searchParams.get(p('startDate')) ?? '')
    setEndDate(searchParams.get(p('endDate')) ?? '')
    setTrainingGap(searchParams.get(p('trainingGap')) === '1')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams.toString(), paramPrefix])

  // Accepts the picked detachment's id (or '' when cleared via
  // DetachmentPicker's onChange(null)) and writes the `det` URL param,
  // wrapped in the existing useTransition so the "Updating…" indicator
  // still tracks the server round-trip.
  //
  // Each of these also marks qField's CURRENT draft committed before firing
  // — writeNow bundles it into the same request, so qField's own
  // echo-guard must be told that's what actually landed, or the next
  // legitimate echo mismatches it and gets wrongly adopted (see
  // lib/use-url-draft.ts on `markCommitted`).
  function pickDet(id: string) {
    setDet(id)
    qField.markCommitted(qField.draft)
    writeNow({ det: id })
  }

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

  function changeTrainingGap(v: boolean) {
    setTrainingGap(v)
    qField.markCommitted(qField.draft)
    writeNow({ trainingGap: v })
  }

  const hasFilters = !!(qField.draft || (showDetachment && det) || type || status || startDate || endDate || trainingGap)
  const filterCount = activeFilterCount({ q: qField.draft, det, type, status, startDate, endDate, trainingGap }, showDetachment)

  // Reset clears only THIS table's own prefixed keys (q/det/type/status/
  // startDate/endDate/sort/page/pageSize) — a sibling prefixed table's params
  // on the same URL are left untouched. Replaces the old `<Link href={pathname}>`
  // (which cleared the ENTIRE URL — fine for a single-table page, wrong once a
  // second prefixed table shares it).
  function deleteOwnKeys(sp: URLSearchParams) {
    ;['q', 'det', 'type', 'status', 'startDate', 'endDate', 'trainingGap', 'sort', 'page', 'pageSize'].forEach((k) => sp.delete(p(k)))
  }
  const resetHref = hrefWith(deleteOwnKeys)

  // On a plain click, write from the latest query and empty this bar's fields: a waiting search would bring the old filters back, and
  // a search or pick whose page has not landed leaves the URL value unchanged, so nothing re-syncs. Only this bar's search box:
  // one waiting in the sibling table on the same URL must survive.
  function reset(e: { preventDefault: () => void }) {
    e.preventDefault()
    qField.markCommitted('')
    qField.setDraft('')
    setDet('')
    setType('')
    setStatus('')
    setStartDate('')
    setEndDate('')
    setTrainingGap(false)
    startTransition(() => writeParams(deleteOwnKeys, { push: true }))
  }

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4">
      <Button
        type="button"
        variant="outline"
        className={`md:hidden w-full justify-between ${TAP_MD}`}
        aria-expanded={filtersOpen}
        aria-controls={fieldsId}
        onClick={() => setFiltersOpen((v) => !v)}
      >
        <span>Filters ({filterCount})</span>
        {filtersOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
      </Button>
      <div
        id={fieldsId}
        className={`${filtersOpen ? 'grid mt-3 md:mt-0' : 'hidden'} md:grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3`}
      >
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
              className={`w-full pl-9 pr-9 py-2 text-base md:text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
            />
            {qField.draft && (
              <button
                type="button"
                onClick={() => qField.setDraft('')}
                className={`absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-gray-600 ${TAP_ICON_MD}`}
                aria-label="Clear"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>
        </div>

        {/* Detachment typeahead — hidden for portal callers that are already
            scoped to the supervisor's own detachments server-side. Records is
            a historical archive, so it's the one tab whose picker must keep
            terminated detachments searchable (activeOnly: false); the picker
            auto-badges non-operational results "TERMINATED" for both the
            dropdown and the selected chip. */}
        {showDetachment && (
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Detachment</label>
          <DetachmentPicker
            key={det || 'empty'}
            name="records_det"
            defaultValue={det}
            placeholder="Detachment (incl. terminated)"
            searchOpts={{ activeOnly: false }}
            recentKey="gm-filter"
            onChange={(d) => pickDet(d?.id ?? '')}
          />
        </div>
        )}

        {/* Movement type */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Movement type</label>
          <select
            value={type}
            onChange={(e) => changeType(e.target.value)}
            className={`w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white ${TAP_SELECT_MD}`}
          >
            <option value="">All types</option>
            {movementTypes.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>

        {/* Review status — only rendered when the caller supplies options
            (the admin Records page passes the full canonical taxonomy; the
            portal's Movements tab adds the synthetic 'out' option). */}
        {statusOptions && (
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Status</label>
            <select
              value={status}
              onChange={(e) => changeStatus(e.target.value)}
              className={`w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white ${TAP_SELECT_MD}`}
            >
              <option value="">All statuses</option>
              {statusOptions.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Start date — filters on effective_date */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Start date on/after</label>
          <input
            type="date"
            value={startDate}
            onChange={(e) => changeStartDate(e.target.value)}
            className={`w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white ${TAP_MD}`}
          />
        </div>

        {/* End date — filters on expected_return */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">End date on/before</label>
          <input
            type="date"
            value={endDate}
            onChange={(e) => changeEndDate(e.target.value)}
            className={`w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white ${TAP_MD}`}
          />
        </div>

        {/* Training gap — narrows to assignment_order rows with a stamped
            training_warning snapshot (lib/movements/training-warning.ts). */}
        <div className="flex items-end pb-2">
          <label
            className={`inline-flex items-center gap-1.5 text-sm cursor-pointer whitespace-nowrap ${TAP_MD}`}
            title="Assignment Orders filed when the guard had an incomplete or overdue enforced-training requirement."
          >
            {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD
                and is the real 44px target; a min-height on a replaced
                element sizes the glyph, not the hit area. */}
            <input
              type="checkbox"
              checked={trainingGap}
              onChange={(e) => changeTrainingGap(e.target.checked)}
              className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <span className="text-gray-700">Training gap only</span>
          </label>
        </div>
      </div>

      {(hasFilters || isPending) && (
        <div className="mt-3 flex items-center justify-between gap-3">
          {hasFilters ? (
            <Link href={resetHref} scroll={false} onNavigate={reset} className={`text-sm text-gray-600 hover:text-gray-900 ${TAP_MD} block`}>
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
