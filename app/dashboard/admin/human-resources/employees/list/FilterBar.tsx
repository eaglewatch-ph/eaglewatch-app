'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { STATUS_LABELS } from '@/lib/employees'
import { useUrlDraft } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import type { EmployeeStatus } from '@/types/master-lists'
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetFooter,
  SheetClose,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

interface FilterBarProps {
  detachments: { id: string; name: string }[]
  initial: { det?: string; code?: string; status?: string; q?: string; reapplied?: string; rehiredAwol?: string }
  /**
   * Statuses to omit from the Status dropdown. Opt-in only — omitting this
   * prop shows every EmployeeStatus (used by the employees masterlist page).
   * Consumers like the Supervisors roster (which already excludes
   * permanent-out statuses from its query) pass EMPLOYEE_INACTIVE_STATUSES
   * here so the dropdown never offers a filter that always returns 0 rows.
   */
  excludeStatuses?: readonly EmployeeStatus[]
}

export default function FilterBar({ detachments, initial, excludeStatuses = [] }: FilterBarProps) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()

  const [det,    setDet]    = useState(initial.det    ?? '')
  const [status, setStatus] = useState(initial.status ?? '')
  const [reapplied, setReapplied] = useState(initial.reapplied === '1')
  const [rehiredAwol, setRehiredAwol] = useState(initial.rehiredAwol === '1')

  // Detachment typeahead popover state
  const [detOpen, setDetOpen] = useState(false)
  const [detSearch, setDetSearch] = useState('')
  const detRef = useRef<HTMLDivElement>(null)

  // Close detachment popover on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (detRef.current && !detRef.current.contains(e.target as Node)) {
        setDetOpen(false)
      }
    }
    if (detOpen) document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [detOpen])

  // Writes the FULL filter set to the URL immediately. `overrides` carries
  // whichever field triggered this write — its setter hasn't re-rendered
  // yet, so the state var alone would still read the old value.
  function writeNow(overrides: {
    det?: string; code?: string; status?: string; q?: string
    reapplied?: boolean; rehiredAwol?: boolean
  }) {
    const next = {
      det: overrides.det ?? det,
      code: overrides.code ?? codeField.draft,
      status: overrides.status ?? status,
      q: overrides.q ?? qField.draft,
      reapplied: overrides.reapplied ?? reapplied,
      rehiredAwol: overrides.rehiredAwol ?? rehiredAwol,
    }
    writeParams((sp) => {
      for (const k of [...sp.keys()]) sp.delete(k) // snapshot keys first — do not mutate while iterating
      if (next.det)       sp.set('det',       next.det)
      if (next.code)      sp.set('code',      next.code)
      if (next.status)    sp.set('status',    next.status)
      if (next.q)         sp.set('q',         next.q)
      if (next.reapplied) sp.set('reapplied', '1')
      if (next.rehiredAwol) sp.set('rehiredAwol', '1')
    })
  }

  // Guard Code and the name/code search box each debounce their own commit
  // and ignore their own echo coming back down from the URL — see
  // lib/use-url-draft.ts ("eats keystrokes" bug). Both funnel into
  // writeNow so a commit from either still carries every other field's
  // current value (det/status/reapplied/rehiredAwol, and whichever text
  // field DIDN'T just commit).
  const codeField = useUrlDraft(searchParams.get('code') ?? '', (value) => writeNow({ code: value }), { debounceMs: 250 })
  const qField = useUrlDraft(searchParams.get('q') ?? '', (value) => writeNow({ q: value }), { debounceMs: 250 })

  // Sync det/status/reapplied/rehiredAwol from URL on outside changes (e.g.
  // Reset link, back button). Guard Code and Search are NOT looped in here —
  // they're plain <select>/checkbox-backed params with no draft of their
  // own, so blindly adopting them is safe; the two TEXT fields are handled
  // by their own useUrlDraft hooks above precisely because blind adoption
  // is the "eats keystrokes" bug.
  useEffect(() => {
    setDet(searchParams.get('det') ?? '')
    setStatus(searchParams.get('status') ?? '')
    setReapplied(searchParams.get('reapplied') === '1')
    setRehiredAwol(searchParams.get('rehiredAwol') === '1')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams.toString()])

  const filteredDet = useMemo(() => {
    const ql = detSearch.trim().toLowerCase()
    if (!ql) return detachments
    return detachments.filter((d) => d.name.toLowerCase().includes(ql))
  }, [detSearch, detachments])

  const selectedDet = detachments.find((d) => d.id === det)

  // Non-text fields write immediately and bundle in the two text fields'
  // CURRENT drafts (not their last commit) — so mark those drafts committed
  // here too. Otherwise each hook's echo-guard goes stale: the URL now
  // carries a value neither hook ever called `commit()` with, so the next
  // legitimate echo of it mismatches `lastCommittedRef` and gets wrongly
  // treated as "external", wiping whatever's typed by the time it lands.
  function pickDet(id: string) {
    setDet(id)
    setDetOpen(false)
    setDetSearch('')
    codeField.markCommitted(codeField.draft)
    qField.markCommitted(qField.draft)
    writeNow({ det: id })
  }

  function changeStatus(value: string) {
    setStatus(value)
    codeField.markCommitted(codeField.draft)
    qField.markCommitted(qField.draft)
    writeNow({ status: value })
  }

  function changeReapplied(value: boolean) {
    setReapplied(value)
    codeField.markCommitted(codeField.draft)
    qField.markCommitted(qField.draft)
    writeNow({ reapplied: value })
  }

  function changeRehiredAwol(value: boolean) {
    setRehiredAwol(value)
    codeField.markCommitted(codeField.draft)
    qField.markCommitted(qField.draft)
    writeNow({ rehiredAwol: value })
  }

  const activeCount = (det ? 1 : 0) + (codeField.draft ? 1 : 0) + (status ? 1 : 0) + (qField.draft ? 1 : 0) + (reapplied ? 1 : 0) + (rehiredAwol ? 1 : 0)
  const hasFilters = activeCount > 0

  // Reusable controls block (rendered both inline on desktop and inside the
  // mobile sheet body). State is hoisted to FilterBar so both renders share it.
  const reappliedCheckbox = (
    <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-gray-700 cursor-pointer mt-3')}>
      {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
      <input
        type="checkbox"
        checked={reapplied}
        onChange={(e) => changeReapplied(e.target.checked)}
        className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
      />
      Reapplied only
      <span
        className="text-xs text-gray-400 cursor-help"
        title="Show only employees with at least one previous guard_code (rehired after prior employment)."
      >
        ⓘ
      </span>
    </label>
  )

  const rehiredAwolCheckbox = (
    <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-gray-700 cursor-pointer mt-3')}>
      {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
      <input
        type="checkbox"
        checked={rehiredAwol}
        onChange={(e) => changeRehiredAwol(e.target.checked)}
        className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
      />
      Rehired after AWOL
      <span
        className="text-xs text-gray-400 cursor-help"
        title="Show only employees with permanent-AWOL history (sibling-expanded) who are currently back in play."
      >
        ⓘ
      </span>
    </label>
  )

  const controls = (
    <>
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        {/* Detachment — typeable combobox */}
        <div ref={detRef} className="relative">
          <label className="block text-xs font-medium text-gray-600 mb-1">Detachment</label>
          <button
            type="button"
            onClick={() => { setDetOpen((v) => !v); setDetSearch('') }}
            className={cn(TAP_MD, 'w-full text-left border border-gray-300 rounded-md px-3 py-2 text-sm bg-white flex items-center justify-between hover:bg-gray-50')}
          >
            <span className={selectedDet ? 'text-gray-900 truncate' : 'text-gray-500'}>
              {selectedDet ? selectedDet.name : 'All Detachments'}
            </span>
            <svg className="w-4 h-4 text-gray-400 flex-shrink-0 ml-2" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
          </button>

          {detOpen && (
            <div className="absolute z-50 left-0 right-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg overflow-hidden">
              <div className="relative border-b border-gray-100">
                <svg
                  className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none"
                  fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
                </svg>
                <input
                  type="text"
                  autoFocus
                  value={detSearch}
                  onChange={(e) => setDetSearch(e.target.value)}
                  placeholder="Type to filter detachments…"
                  className={cn(TAP_MD, 'w-full pl-9 pr-9 py-2 text-base md:text-sm focus:outline-none')}
                />
                {detSearch && (
                  <button
                    type="button"
                    onClick={() => setDetSearch('')}
                    className={cn(TAP_ICON_MD, 'absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-gray-600')}
                    aria-label="Clear"
                  >
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                )}
              </div>

              <div className="max-h-72 overflow-y-auto divide-y divide-gray-50">
                {/* "All Detachments" option */}
                <button
                  type="button"
                  onClick={() => pickDet('')}
                  className={cn(TAP_MD, `w-full text-left px-4 py-2 text-sm hover:bg-gray-50 ${!det ? 'bg-blue-50 text-blue-700 font-medium' : 'text-gray-700'}`)}
                >
                  All Detachments
                </button>
                {filteredDet.length === 0 ? (
                  <p className="px-4 py-3 text-sm text-gray-400">No matching detachments.</p>
                ) : (
                  filteredDet.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => pickDet(d.id)}
                      className={cn(TAP_MD, `w-full text-left px-4 py-2 text-sm hover:bg-gray-50 ${d.id === det ? 'bg-blue-50 text-blue-700 font-medium' : 'text-gray-700'}`)}
                    >
                      {d.name}
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {/* Guard Code */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Guard Code</label>
          <input
            type="text"
            value={codeField.draft}
            onChange={(e) => codeField.setDraft(e.target.value)}
            placeholder="e.g. 14010"
            className={cn(TAP_MD, 'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white')}
          />
        </div>

        {/* Status */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Status</label>
          <select
            value={status}
            onChange={(e) => changeStatus(e.target.value)}
            className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white')}
          >
            <option value="">All Statuses</option>
            {(Object.keys(STATUS_LABELS) as EmployeeStatus[])
              .filter((s) => !excludeStatuses.includes(s))
              .map((s) => (
                <option key={s} value={s}>{STATUS_LABELS[s]}</option>
              ))}
          </select>
        </div>

        {/* Search by name or guard code */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Search by name or guard code</label>
          <div className="relative">
            <svg
              className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none"
              fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
            </svg>
            <input
              type="text"
              value={qField.draft}
              onChange={(e) => qField.setDraft(e.target.value)}
              placeholder="e.g. Pelarta or 17285"
              className={cn(TAP_MD, 'w-full pl-9 pr-9 py-2 text-base md:text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500')}
            />
            {qField.draft && (
              <button
                type="button"
                onClick={() => qField.setDraft('')}
                className={cn(TAP_ICON_MD, 'absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-gray-600')}
                aria-label="Clear"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  )

  return (
    <>
      {/* Desktop ≥ md: inline filter row */}
      <div className="hidden md:block bg-white border border-gray-200 rounded-xl p-4 mb-4">
        {controls}
        <div className="mt-2 flex items-center gap-4">
          {reappliedCheckbox}
          {rehiredAwolCheckbox}
          {hasFilters && (
            <Link href={pathname} className={cn(TAP_MD, 'inline-flex items-center text-sm text-gray-600 hover:text-gray-900 ml-auto')}>
              Reset filters
            </Link>
          )}
        </div>
      </div>

      {/* Mobile < md: button + sheet */}
      <div className="md:hidden mb-4 flex items-center gap-2">
        <Sheet>
          <SheetTrigger asChild>
            <button
              type="button"
              className={cn(TAP_MD, 'flex items-center gap-2 text-sm border border-gray-300 rounded-md px-3 py-1.5 bg-white hover:bg-gray-50')}
            >
              <svg className="w-4 h-4 text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 4h18M6 12h12M10 20h4" />
              </svg>
              Filters
              {activeCount > 0 && (
                <span className="text-xs bg-blue-600 text-white rounded-full px-2 py-0.5">
                  {activeCount}
                </span>
              )}
            </button>
          </SheetTrigger>
          <SheetContent side="bottom" className="rounded-t-2xl max-h-[85dvh] overflow-y-auto">
            <SheetHeader>
              <SheetTitle>Filter employees</SheetTitle>
            </SheetHeader>
            <div className="px-4">
              {controls}
              <div className="mt-2">{reappliedCheckbox}</div>
              <div className="mt-2">{rehiredAwolCheckbox}</div>
            </div>
            <SheetFooter className="flex-row gap-2">
              {hasFilters && (
                <Link
                  href={pathname}
                  className={cn(TAP_MD, 'inline-flex items-center justify-center flex-1 text-center text-sm px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50')}
                >
                  Reset all
                </Link>
              )}
              <SheetClose asChild>
                <button
                  type="button"
                  className={cn(TAP_MD, 'flex-1 text-sm px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700')}
                >
                  Apply
                </button>
              </SheetClose>
            </SheetFooter>
          </SheetContent>
        </Sheet>

        {hasFilters && (
          <span className="text-xs text-gray-500">
            {activeCount} filter{activeCount === 1 ? '' : 's'} active
          </span>
        )}
      </div>
    </>
  )
}
