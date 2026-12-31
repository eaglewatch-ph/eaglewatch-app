// components/admin/queue-page/FilterBar.tsx
//
// Stateless filter bar. Consumers pass:
//   - typePills: array describing per-type chips (id + label + count). The
//     bar renders them; selection state is owned by the parent via URL.
//   - search: defaultValue + placeholder. The bar emits onSearchChange with
//     a debounced final value; URL writes happen in the parent.
//   - detachmentPicker: optional. Renders the existing DetachmentPicker;
//     remounted when the URL-owned detachmentId changes.
//   - extraSlots: React node injected to the right (e.g., GM's "show
//     terminal types" toggle).
//
// On screens < md, all controls collapse into a single "Filters" button
// that opens a bottom-sheet modal — implemented inline here.

'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { useUrlDraft } from '@/lib/use-url-draft'
import type { FilterBarConfig } from './types'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

type Props = FilterBarConfig & {
  activePillId?: string | null
  onPillClick?: (id: string | null) => void
  searchValue: string
  onSearchChange: (value: string) => void
  detachmentId: string | null
  onDetachmentChange: (id: string | null) => void
  inputRef?: React.Ref<HTMLInputElement>
  // True while a search-driven URL change is mid-flight → shows a spinner.
  loading?: boolean
  // Count for the mobile "Filters" button badge (0 hides it).
  activeFilterCount?: number
  // Filled with a function that drops the search draft and its pending debounced commit; the shell calls it when a chip clears the search.
  searchResetRef?: React.MutableRefObject<(() => void) | null>
}

const SEARCH_DEBOUNCE_MS = 300

export default function FilterBar(props: Props) {
  const { typePills, search, detachmentPicker, extraSlots, activePillId, onPillClick,
          searchValue, onSearchChange, detachmentId, onDetachmentChange, inputRef,
          loading, activeFilterCount, controlsOnTop, searchResetRef } = props
  const [sheetOpen, setSheetOpen] = useState(false)
  const sheetRef = useRef<HTMLDivElement>(null)
  useFocusTrap(sheetOpen, sheetRef)
  const baseId = useId()
  // The shell passes `inputRef` down so its '/' shortcut can focus the field.
  // We need a handle of our own too (caret restoration below), so the desktop
  // input gets a callback ref that feeds both.
  const localInputRef = useRef<HTMLInputElement | null>(null)
  const setSearchInputRef = useCallback((el: HTMLInputElement | null) => {
    localInputRef.current = el
    if (typeof inputRef === 'function') inputRef(el)
    else if (inputRef) (inputRef as React.RefObject<HTMLInputElement | null>).current = el
  }, [inputRef])
  // Local draft + debounce so each keystroke doesn't push a URL change. The
  // hook's echo-guard is why a slow page doesn't "eat" keystrokes — see
  // lib/use-url-draft.ts for the full story.
  const { draft, setDraft, commit: commitSearch, markCommitted } = useUrlDraft(
    searchValue,
    onSearchChange,
    { debounceMs: SEARCH_DEBOUNCE_MS, inputRef: localInputRef },
  )
  // A chip's X / Clear all removes the search through the page's own URL write: a debounced commit still pending would put the typed text
  // back afterwards (#2630). markCommitted('') cancels the timer and keeps the hook's echo-guard in step with the empty draft.
  if (searchResetRef) searchResetRef.current = () => { markCommitted(''); setDraft('') }

  // Enter commits the query immediately (skips the debounce) — preventDefault so
  // it never submits a surrounding <form>.
  //
  // Escape clears the field, same as the ✕. Once it's already empty there's
  // nothing left to clear, so on desktop it hands focus back to the page (the
  // way out of the field that '/' got you into, so j/k row navigation resumes);
  // in the mobile sheet it falls through untouched so the sheet's own Escape
  // handler can dismiss it. A handled Escape calls preventDefault, which is
  // exactly what that handler checks before closing the sheet behind us.
  function onSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>, place: 'desktop' | 'mobile') {
    if (e.key === 'Enter') {
      e.preventDefault()
      // commitSearch (the hook's `commit`) clears any pending debounce itself.
      commitSearch(draft)
      return
    }
    if (e.key !== 'Escape') return
    if (draft) {
      e.preventDefault()
      setDraft('')
      commitSearch('')
      return
    }
    if (place === 'desktop') {
      e.preventDefault()
      e.currentTarget.blur()
    }
  }

  // Mobile sheet matches PhotoLightbox modal pattern: Escape to dismiss + body scroll lock.
  useEffect(() => {
    if (!sheetOpen) return
    function onKey(e: KeyboardEvent) {
      // A child that handled Escape (e.g. an open SearchableSelect dropdown)
      // calls preventDefault — don't also close the sheet behind it. In the
      // App Router React hydrates `document`, so React's delegated listener and
      // this one share a target and stopPropagation alone can't shield us.
      if (e.key === 'Escape' && !e.defaultPrevented) setSheetOpen(false)
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [sheetOpen])

  const pillRow = typePills && typePills.length > 0 && (
    <div className="flex flex-wrap gap-1.5">
      <button
        type="button"
        onClick={() => onPillClick?.(null)}
        className={`text-xs px-2.5 py-1 rounded-full border inline-flex items-center ${TAP_MD} ${activePillId == null ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'}`}
      >All</button>
      {typePills.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={() => onPillClick?.(p.id)}
          className={`text-xs px-2.5 py-1 rounded-full border inline-flex items-center ${TAP_MD} ${activePillId === p.id ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'}`}
        >{p.label}{typeof p.count === 'number' ? <span className="ml-1 text-gray-400">({p.count})</span> : null}</button>
      ))}
    </div>
  )

  // The search control renders in two places (desktop row + mobile sheet), so
  // it's a function: each place gets a unique id (label htmlFor would collide
  // otherwise) and only the desktop instance carries the keyboard-focus ref.
  // A magnifier icon sits left; a clear (×) button — or a spinner while a
  // search is in flight — sits right.
  function renderSearch(place: 'desktop' | 'mobile') {
    if (!search) return null
    const id = `${baseId}-search-${place}`
    const control = (
      <div className="relative w-full md:w-64">
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400"
          fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
        </svg>
        <input
          id={id}
          ref={place === 'desktop' ? setSearchInputRef : undefined}
          type="search"
          placeholder={search.placeholder}
          aria-label={search.label ?? search.placeholder}
          value={draft}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => onSearchKeyDown(e, place)}
          // pr-11 below `md` makes room for the 44px clear button — a full-size
          // button sitting over the text is worse than a short one, so the
          // field gives up the space (same trade as DetachmentPicker's).
          className={`h-10 w-full rounded border border-gray-300 pl-8 pr-11 md:pr-8 text-base md:text-sm [&::-webkit-search-cancel-button]:appearance-none ${TAP_MD}`}
        />
        {loading ? (
          <svg
            aria-hidden="true"
            className="absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-gray-400"
            viewBox="0 0 24 24" fill="none"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth={4} />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
          </svg>
        ) : draft ? (
          <button
            type="button"
            aria-label="Clear search"
            onClick={(e) => {
              setDraft('')
              commitSearch('')
              e.currentTarget.parentElement?.querySelector('input')?.focus()
            }}
            className={`absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-gray-400 hover:text-gray-600 ${TAP_ICON_MD}`}
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        ) : null}
      </div>
    )
    // A label aligns the search with the labeled secondary-filter selects
    // (Area/City/Company) and makes the visible label click-to-focus.
    return search.label ? (
      <div className="min-w-[150px]">
        <label htmlFor={id} className="block text-xs text-gray-500 mb-1">{search.label}</label>
        {control}
      </div>
    ) : control
  }

  const detPicker = detachmentPicker && (
    <DetachmentPicker
      key={detachmentId ?? 'empty'}
      name="detachment_filter"
      defaultValue={detachmentId ?? ''}
      placeholder={detachmentPicker.detLabel}
      searchOpts={detachmentPicker.searchOpts}
      recentKey={detachmentPicker.recentKey}
      onChange={(d) => onDetachmentChange(d?.id ?? null)}
    />
  )

  // A list with nothing to filter gets no bar (not even the phone's "Filters" button).
  if (!pillRow && !search && !detachmentPicker && !extraSlots) return null

  return (
    <div className="mb-3">
      {/* Desktop layout. Default: with type-pills the bar splits pills-left /
          controls-right (justify-between); without pills (e.g. Detachments,
          Manpower Deviation) the left side is empty, so left-align the
          controls. When `controlsOnTop`, stack the controls on their own row
          ABOVE the pills instead (Guard Requests). */}
      {controlsOnTop ? (
        <div className="hidden md:flex md:flex-col md:gap-2">
          <div className="flex flex-wrap items-start gap-2 min-w-0">
            {detPicker}
            {renderSearch('desktop')}
            {extraSlots}
          </div>
          {pillRow && (
            <div className="flex items-center gap-3 flex-wrap">
              {pillRow}
            </div>
          )}
        </div>
      ) : (
        <div className={`hidden md:flex md:items-center md:gap-3 ${pillRow ? 'md:justify-between' : ''}`}>
          {pillRow && (
            <div className="flex items-center gap-3 flex-wrap">
              {pillRow}
            </div>
          )}
          <div className="flex flex-wrap items-start gap-2 min-w-0">
            {detPicker}
            {renderSearch('desktop')}
            {extraSlots}
          </div>
        </div>
      )}
      {/* Mobile layout — collapse to single button + sheet */}
      <div className="md:hidden flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setSheetOpen(true)}
          className={`inline-flex items-center gap-1.5 text-sm px-3 py-1.5 rounded border border-gray-300 bg-white ${TAP_MD}`}
        >
          Filters
          {activeFilterCount ? (
            <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-blue-600 px-1 text-[11px] font-medium leading-none text-white">
              {activeFilterCount}
            </span>
          ) : null}
        </button>
        {pillRow}
      </div>
      {sheetOpen && (
        <div
          // tap-ok: full-screen dismiss backdrop for the phone filter sheet.
          // `inset-0` is already the whole viewport — nothing to grow.
          className="md:hidden fixed inset-0 z-40 bg-black/40 flex items-end"
          onClick={() => setSheetOpen(false)}
        >
          <div
            ref={sheetRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="filter-bar-sheet-title"
            className="bg-white w-full p-4 rounded-t-xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 id="filter-bar-sheet-title" className="text-sm font-semibold">Filters</h3>
              <button type="button" onClick={() => setSheetOpen(false)} className={`text-xs text-gray-600 inline-flex items-center px-2 -mr-2 ${TAP_MD}`}>Close</button>
            </div>
            {renderSearch('mobile')}
            {detPicker}
            {extraSlots}
          </div>
        </div>
      )}
    </div>
  )
}
