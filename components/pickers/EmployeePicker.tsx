'use client'

import { useEffect, useRef, useState } from 'react'
import {
  searchEmployees,
  getEmployeeById,
  type EmployeeSearchResult,
  type EmployeeSearchOpts,
} from '@/lib/employee-search'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { employeeStatusPill } from '@/lib/employee-status-pill'
import { TAP_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { getRecentGuards, pushRecentGuard, type RecentGuard } from '@/lib/recent-guards'
import { searchEmployeesOffline } from '@/lib/offline/offline-search'
import { isNetworkError } from '@/lib/offline/queue-handlers'
import { actionFailureText } from '@/lib/ui/failure-text'
import { useOnlineStatus, isOnline } from '@/lib/offline/use-online-status'
import { getTrainingWarningsForGuards } from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { liveTrainingWarningTooltip } from '@/lib/movements/training-warning'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'

// One in-flight recents lookup per key (recentKey + opts + ids), shared by every picker that asks while it is pending; dropped once it settles.
const recentLookups = new Map<string, Promise<EmployeeSearchResult[]>>()
function lookupRecents(key: string, run: () => Promise<EmployeeSearchResult[]>): Promise<EmployeeSearchResult[]> {
  const inFlight = recentLookups.get(key)
  if (inFlight) return inFlight
  const p = run().finally(() => {
    if (recentLookups.get(key) === p) recentLookups.delete(key)
  })
  recentLookups.set(key, p)
  return p
}

type Props = {
  // Form-input name. The component renders a hidden <input> so the
  // selected employee's id flows through a normal form submit.
  name: string
  // Current value (employee id). Empty string = nothing selected.
  defaultValue?: string
  // Display label for the initially-selected employee. Page-level code
  // resolves it via getEmployeeById and passes it down.
  defaultLabel?: string
  // Optional secondary label — shown small/grey under the main one
  // (typical: position or detachment name).
  defaultSubLabel?: string
  placeholder?: string
  required?: boolean
  // Search options forwarded to the server action.
  searchOpts?: EmployeeSearchOpts
  // Called whenever the selection changes (including clear).
  onChange?: (employee: EmployeeSearchResult | null) => void
  // Optional className for the root wrapper.
  className?: string
  // Render the results list in normal document flow instead of an absolute
  // dropdown. Use inside a modal whose card is `overflow-hidden` — an absolute
  // dropdown gets clipped by the card edge (you'd have to scroll to see
  // results); inline flow lets the modal body grow/scroll to reveal them.
  inlineResults?: boolean
  // Focus the search input on mount (e.g. when the picker is the first thing
  // in a freshly-opened modal — saves a tap).
  autoFocus?: boolean
  // When set, remember recently-picked guards (per-browser, keyed by this
  // string) and show them as one-tap chips before any query is typed. Use a
  // distinct key per flow (e.g. 'movement' vs 'request').
  recentKey?: string
  // Opt-in free-text fallback ("reported by"-style fields). When provided,
  // enables a "Pick from roster" / "Type a name" toggle and is the `name` of
  // a second hidden input carrying the display text (picked employee's name,
  // or the typed text). Omit entirely for zero behavior change.
  freeTextName?: string
  // Edit-mode initial free text (used only when freeTextName is set).
  defaultFreeText?: string
  // Opt-in "Training gap" badge (spec: training-assignment-gate). Enable only
  // on assignment-shaped pickers (searchOpts.statusIn: EMPLOYEE_ASSIGNABLE_STATUSES)
  // — deliberately NOT inferred from searchOpts, since that coupling is fragile.
  // Fetches getTrainingWarningsForGuards once per settled result set (never
  // per keystroke) and is a no-op cost-wise for every caller that omits it.
  showTrainingBadge?: boolean
  // One-tap chips shown while nothing is selected and nothing is typed (pick
  // mode, and free mode while the typed text is empty): typically this form's
  // past values. A chip with an employeeId selects that employee (the label is
  // the chip's name, so no sub-label/status/photo); one without fills the
  // free-text field (needs `freeTextName`, otherwise it is not rendered). At
  // most 6 are shown; de-duplicating is the caller's job.
  // `display` (optional) is the chip's visible text / aria name when it should
  // differ from the value the chip applies (e.g. "Me (Ana Cruz)" applies "Ana Cruz").
  suggestions?: { employeeId: string | null; name: string; display?: string }[]
  suggestionsLabel?: string
  // id for the visible text input, so a <label htmlFor> can point at it. Not
  // rendered while an employee is selected (that state has no text input).
  inputId?: string
}

const MIN_QUERY_LEN = 2
const DEBOUNCE_MS = 250
const SEARCH_FAILED_TEXT = "Couldn't search right now. Try again."
const MAX_SUGGESTIONS = 6

export default function EmployeePicker({
  name,
  defaultValue = '',
  defaultLabel = '',
  defaultSubLabel = '',
  placeholder = 'Search by name or guard code…',
  required,
  searchOpts,
  onChange,
  className,
  inlineResults = false,
  autoFocus = false,
  recentKey,
  freeTextName,
  defaultFreeText,
  showTrainingBadge = false,
  suggestions,
  suggestionsLabel = 'Suggestions',
  inputId,
}: Props) {
  const [selected, setSelected] = useState<
    {
      id: string
      label: string
      sub: string
      status?: string | null
      photoUrl?: string | null
      trainingWarning?: AssignmentTrainingWarning | null
    } | null
  >(
    defaultValue ? { id: defaultValue, label: defaultLabel || '(loading…)', sub: defaultSubLabel } : null,
  )
  // Free-text fallback mode — inert unless `freeTextName` is passed.
  const [mode, setMode] = useState<'pick' | 'free'>(
    freeTextName != null && defaultFreeText && !defaultValue ? 'free' : 'pick',
  )
  const [freeText, setFreeText] = useState(defaultFreeText ?? '')
  const [q, setQ] = useState('')
  const [results, setResults] = useState<EmployeeSearchResult[]>([])
  // The trimmed query `results` answers. Enter only picks a row when this
  // equals the current query, so a stale list is never picked mid-typing.
  const [resultsQ, setResultsQ] = useState('')
  const [open, setOpen] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [loading, setLoading] = useState(false)
  const [fromCache, setFromCache] = useState(false)
  // Fixed sentence for a search that failed (not the same as "no match"); cleared by the next search.
  const [searchFailure, setSearchFailure] = useState<string | null>(null)
  const online = useOnlineStatus()
  const wrapRef = useRef<HTMLDivElement>(null)
  // Bumped on every user pick/clear, so an id lookup started before one can tell
  // it is stale (see the defaultValue lookup effect).
  const userEdits = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)

  // Recently-picked guards (per-browser MRU). Loaded AFTER mount so server and
  // first client render match (localStorage is client-only).
  const [recents, setRecents] = useState<RecentGuard[]>([])
  useEffect(() => {
    if (recentKey) setRecents(getRecentGuards(recentKey))
  }, [recentKey])

  // #3013: a saved recent was picked under whatever filters applied THEN (an office employee picked before a supervisor-only roster filter existed,
  // a guard whose status changed since). Offer a chip only for a recent the picker's current searchOpts (employeeTypes, statusIn, detachmentId, the
  // supervisor's detachment scope) still return, looked up by id through the same search. Until that answers no chip is offered. Offline, or when the
  // online lookup fails on the network, the same check runs against the saved roster (#310), under the same filters. searchOpts is keyed by value: callers pass inline literals.
  const optsKey = JSON.stringify(searchOpts ?? {})
  // The chips carry the rows the server returned (current status / detachment), in recents order, not the localStorage copies: clicking one hands
  // those fresh rows to pick() / onChange. No lookup while a guard is selected or in free-text mode (no chip can show), and a mount-time lookup
  // waits for the page to finish streaming like the lookup below. Pickers on one page with the same key, opts and ids (one per import row / DAR row)
  // share a single in-flight request.
  const [verifiedRecents, setVerifiedRecents] = useState<EmployeeSearchResult[]>([])
  const chipsPossible = !selected && mode !== 'free'
  useEffect(() => {
    setVerifiedRecents([])
    if (!recentKey || recents.length === 0 || !chipsPossible) return
    let cancelled = false
    const ids = recents.map((g) => g.id)
    whenStreamSettled()
      .then(() => {
        if (cancelled) return null
        const saved = () => searchEmployeesOffline('', { ...searchOpts, ids, limit: ids.length })
        return online
          ? lookupRecents(recentKey + '|' + optsKey + '|' + ids.join(','), () =>
              searchEmployees('', { ...searchOpts, ids, limit: ids.length })).catch((e) => {
              // Only a dropped request falls back to the saved roster; a refusal (lost access) or a signed-out rejection offers no chip.
              if (isNetworkError(e)) return saved()
              throw e
            })
          : saved()
      })
      .then((rows) => {
        if (cancelled || !rows) return
        const byId = new Map(rows.map((r) => [r.id, r]))
        setVerifiedRecents(ids.flatMap((id) => byId.get(id) ?? []))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- searchOpts is tracked through optsKey
  }, [recentKey, recents, optsKey, online, chipsPossible])

  // A parent that CLEARS the value clears the chip. `selected` is otherwise
  // seeded once from `defaultValue` and never looked at again, so "Reset all"
  // on a filter bar (or removing the guard chip) left the picker still showing
  // the guard the page was no longer filtered by. Keyed on `defaultValue`, so a
  // caller that passes a constant '' and lets the user pick is untouched: the
  // dep never changes, and the effect never re-runs after mount.
  useEffect(() => {
    if (!defaultValue) setSelected(null)
  }, [defaultValue])

  // Resolve the label from the id when only `defaultValue` was given — the same
  // effect DetachmentPicker already carries, and for the same reason: a caller
  // that rehydrates its filter state from the URL knows the id and not the
  // name, so without this the chip reads "(loading…)" for as long as the filter
  // is on. UIR Statistics' guard filter is exactly that caller.
  useEffect(() => {
    if (!defaultValue || defaultLabel) return
    let cancelled = false
    const editsAtStart = userEdits.current
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? null : getEmployeeById(defaultValue)))
      .then((e) => {
        if (cancelled || !e) return
        // The user cleared ("Change") or picked while this waited for the page to settle or
        // the lookup was in flight: keep their choice — overwriting it would re-submit the
        // association they removed.
        // A parent-supplied id change is not a user edit, so it still lands.
        if (userEdits.current !== editsAtStart) return
        setSelected({
          id: e.id,
          label: e.full_name || '(unnamed)',
          sub: e.position ?? e.detachment_name ?? '',
          status: e.status,
          photoUrl: e.photo_url,
        })
      })
      .catch(() => { /* offline / no access — leave the id-only chip */ })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultValue])

  // Focus the input on mount when asked (first field in a fresh modal).
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus()
  }, [autoFocus])

  // Click-outside-to-close. With `freeTextName`, text typed but never chosen is
  // kept as typed (commitTyped) so what the admin sees is what saves.
  const commitTypedRef = useRef<() => void>(() => {})
  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
        commitTypedRef.current()
      }
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [])

  // Safari does not focus a button on click, so a click on a result row blurs the
  // input with relatedTarget null. Remember that the pointer went down inside the
  // picker so that blur is not mistaken for "left the picker".
  const pointerInside = useRef(false)
  useEffect(() => {
    const up = () => { pointerInside.current = false }
    document.addEventListener('mouseup', up)
    return () => document.removeEventListener('mouseup', up)
  }, [])

  // Opt-in "Training gap" badges, keyed by guard id — populated by the
  // settled-results effect below. Cleared on every keystroke so a badge from
  // a previous query's results can never render against the new list.
  const [trainingWarnings, setTrainingWarnings] = useState<Record<string, AssignmentTrainingWarning>>({})

  // Debounced search. Online → server action; offline → the IndexedDB cache
  // (seeded by PickerCacheSeeder). If the online call fails with a network error
  // mid-flight (signal dropped after isOnline() read true), fall back to the cache
  // so the field form stays fillable; any other failure (a refusal) shows no rows.
  useEffect(() => {
    const trimmed = q.trim()
    if (showTrainingBadge) setTrainingWarnings({})
    setSearchFailure(null)
    if (trimmed.length < MIN_QUERY_LEN) {
      setResults([])
      setLoading(false)
      setFromCache(false)
      return
    }
    setLoading(true)
    // Set by the cleanup: a search whose effect has been superseded (newer
    // keystroke, changed opts, unmount) must not touch state when it settles,
    // or a slow earlier response overwrites the newer one (#1583).
    let cancelled = false
    const t = setTimeout(async () => {
      const offlineNow = !isOnline()
      try {
        const rows = offlineNow
          ? await searchEmployeesOffline(trimmed, searchOpts)
          : await searchEmployees(trimmed, searchOpts)
        if (cancelled) return
        setResults(rows)
        setResultsQ(trimmed)
        setFromCache(offlineNow)
        setActiveIdx(0)
      } catch (e) {
        if (cancelled) return
        // Only a dropped request falls back to the saved roster: a refused search (lost access: Forbidden) must not list the phone's former roster.
        if (!isNetworkError(e)) {
          setResults([])
          setFromCache(false)
          setSearchFailure(actionFailureText(e, SEARCH_FAILED_TEXT))
          return
        }
        try {
          const rows = await searchEmployeesOffline(trimmed, searchOpts)
          if (cancelled) return
          setResults(rows)
          setResultsQ(trimmed)
          setFromCache(true)
          setActiveIdx(0)
        } catch (offlineErr) {
          if (cancelled) return
          setResults([])
          setFromCache(false)
          setSearchFailure(actionFailureText(offlineErr, SEARCH_FAILED_TEXT))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [q, searchOpts, online, showTrainingBadge])

  // Training-gap badges — fetched ONCE per settled result set, never per
  // keystroke: keyed on the `results` array itself, which only changes when
  // the debounced search above resolves. Zero cost when not opted in. Skipped
  // entirely offline (no cache fallback for this advisory signal).
  useEffect(() => {
    if (!showTrainingBadge || !online || results.length === 0) {
      return
    }
    let cancelled = false
    getTrainingWarningsForGuards(results.map((r) => r.id))
      .then((res) => {
        if (cancelled) return
        if ('ok' in res) setTrainingWarnings(res.warnings)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [showTrainingBadge, results, online])

  function pick(r: EmployeeSearchResult) {
    userEdits.current++
    const sub = r.position ?? r.detachment_name ?? ''
    setSelected({
      id: r.id,
      label: r.full_name || '(unnamed)',
      sub,
      status: r.status,
      photoUrl: r.photo_url,
      trainingWarning: trainingWarnings[r.id] ?? null,
    })
    setQ('')
    setOpen(false)
    setResults([])
    if (recentKey) {
      pushRecentGuard(recentKey, {
        id: r.id, full_name: r.full_name, position: r.position, guard_code: r.guard_code,
        status: r.status, photo_url: r.photo_url, detachment_id: r.detachment_id, detachment_name: r.detachment_name,
      })
    }
    onChange?.(r)
  }

  function clear() {
    userEdits.current++
    setSelected(null)
    setQ('')
    setResults([])
    onChange?.(null)
  }

  // "Use <q> as typed": keep the typed text as the free-text value. No-op unless
  // the picker is in pick mode with typed text and no selection.
  const typedText = q.trim()
  const canUseTyped = freeTextName != null && mode === 'pick' && !selected && typedText.length > 0
  function commitTyped() {
    if (!canUseTyped) return
    setMode('free')
    setFreeText(typedText)
    setQ('')
    setResults([])
    setOpen(false)
    onChange?.(null)
  }
  commitTypedRef.current = commitTyped

  function onWrapBlur(e: React.FocusEvent<HTMLDivElement>) {
    if (pointerInside.current) return
    if (e.relatedTarget && wrapRef.current?.contains(e.relatedTarget as Node)) return
    commitTyped()
  }

  // A suggestion chip. With an employee id: select that employee. The chip only
  // knows the name, so the selection carries just id + label; `onChange` gets a
  // result with every other field null (honest: unknown, not guessed).
  function chooseSuggestion(s: { employeeId: string | null; name: string; display?: string }) {
    userEdits.current++
    if (s.employeeId) {
      setSelected({ id: s.employeeId, label: s.name, sub: '' })
      setMode('pick')
      setQ('')
      setResults([])
      setOpen(false)
      onChange?.({
        id: s.employeeId, full_name: s.name, position: null, guard_code: null,
        status: null, photo_url: null, detachment_id: null, detachment_name: null,
      })
    } else {
      setMode('free')
      setFreeText(s.name)
      onChange?.(null)
    }
  }

  // Free-text fallback toggle (only reachable when `freeTextName` is set).
  function switchToFree() {
    if (selected) {
      userEdits.current++
      setSelected(null)
      onChange?.(null)
    }
    // Text already typed in the search box moves over (never over existing free text).
    if (freeText === '' && typedText) {
      setFreeText(typedText)
      setQ('')
      setResults([])
      setOpen(false)
    }
    setMode('free')
  }

  function switchToPick() {
    setMode('pick')
  }

  // Rows in the dropdown: the results, plus the "as typed" row at index results.length.
  const rowCount = results.length + (canUseTyped ? 1 : 0)

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Enter in the search box must never submit the parent form.
    if (e.key === 'Enter') {
      e.preventDefault()
      const fresh = !loading && resultsQ === q.trim()
      const r = open && fresh ? results[activeIdx] : undefined
      if (r) pick(r)
      else commitTyped()
      return
    }
    if (!open || rowCount === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => Math.min(i + 1, rowCount - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }

  const chips = (suggestions ?? [])
    .filter((s) => s.employeeId || freeTextName != null)
    .slice(0, MAX_SUGGESTIONS)
  const showChips =
    chips.length > 0 &&
    !selected &&
    q.trim() === '' &&
    (mode === 'pick' || (freeTextName != null && freeText === ''))

  return (
    <div
      ref={wrapRef}
      className={`relative ${className ?? ''}`}
      onMouseDown={() => { pointerInside.current = true }}
      onBlur={onWrapBlur}
      /* tap-ok: the wrapper only records that a pointer went down inside the
         picker (so blur doesn't commit mid-click); it is not itself a control —
         the inputs and buttons inside carry their own tap sizing. */
    >
      {/* Hidden input for form submission */}
      <input
        type="hidden"
        name={name}
        value={freeTextName != null && mode === 'free' ? '' : (selected?.id ?? '')}
        required={freeTextName == null && required}
      />
      {/* Free-text fallback hidden input — only rendered when opted in. */}
      {freeTextName != null && (
        <input
          type="hidden"
          name={freeTextName}
          value={mode === 'free' ? freeText : (selected?.label ?? (typedText || (defaultFreeText ?? '')))}
          required={required}
        />
      )}

      {freeTextName != null && (
        <div className="flex items-center gap-1 mb-1.5 text-xs">
          <button
            type="button"
            onClick={switchToPick}
            className={`inline-flex items-center px-2 py-0.5 rounded ${TAP_MD} ${
              mode === 'pick' ? 'bg-blue-50 text-blue-700 font-medium' : 'text-gray-500 hover:bg-gray-100'
            }`}
          >
            Pick from roster
          </button>
          <span className="text-gray-300">·</span>
          <button
            type="button"
            onClick={switchToFree}
            className={`inline-flex items-center px-2 py-0.5 rounded ${TAP_MD} ${
              mode === 'free' ? 'bg-blue-50 text-blue-700 font-medium' : 'text-gray-500 hover:bg-gray-100'
            }`}
          >
            Type a name
          </button>
        </div>
      )}

      {freeTextName != null && mode === 'free' ? (
        <input
          type="text"
          id={inputId}
          value={freeText}
          onChange={(e) => setFreeText(e.target.value)}
          placeholder="Type a name…"
          className={`w-full px-3 py-2 text-base md:text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
          required={required}
        />
      ) : selected ? (
        <div className="flex items-center gap-2 px-3 py-2 border border-gray-300 rounded-md bg-white">
          <GuardThumbnail id={selected.id} fullName={selected.label} photoUrl={selected.photoUrl} size={32} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <p className="text-sm font-medium text-gray-900 truncate">{selected.label}</p>
              {(() => {
                const pill = employeeStatusPill(selected.status)
                return pill ? (
                  <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${pill.className}`}>{pill.label}</span>
                ) : null
              })()}
              {selected.trainingWarning && (
                <span
                  className="shrink-0 rounded border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800"
                  title={liveTrainingWarningTooltip(selected.trainingWarning)}
                  aria-label={liveTrainingWarningTooltip(selected.trainingWarning)}
                >
                  Training gap
                </span>
              )}
            </div>
            {selected.sub && (
              <p className="text-xs text-gray-500 truncate">{selected.sub}</p>
            )}
          </div>
          <button
            type="button"
            onClick={clear}
            className={`inline-flex items-center text-xs text-gray-500 hover:text-red-600 px-2 py-0.5 rounded hover:bg-gray-100 ${TAP_MD}`}
            aria-label="Clear selection"
          >
            Change
          </button>
        </div>
      ) : (
        <div className="relative">
          <svg
            className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
          </svg>
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setOpen(true)
            }}
            onFocus={() => q.trim().length >= MIN_QUERY_LEN && setOpen(true)}
            onKeyDown={onKeyDown}
            placeholder={placeholder}
            className={`w-full pl-9 pr-3 py-2 text-base md:text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
          />
        </div>
      )}

      {showChips && (
        <div className="mt-2">
          <p className="text-[10px] uppercase tracking-wide font-medium text-gray-400 mb-1">{suggestionsLabel}</p>
          <div className="flex flex-wrap gap-1.5">
            {chips.map((s) => (
              <button
                key={`${s.employeeId ?? 'free'}:${s.name}`}
                type="button"
                aria-label={`Use ${s.display ?? s.name}`}
                onClick={() => chooseSuggestion(s)}
                className={`inline-flex items-center rounded-full border border-gray-200 bg-white px-2.5 py-1 text-xs hover:border-blue-400 hover:bg-blue-50 ${TAP_MD}`}
              >
                <span className="font-medium text-gray-800 max-w-[10rem] truncate">{s.display ?? s.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!selected && mode !== 'free' && recentKey && verifiedRecents.length > 0 && q.trim().length < MIN_QUERY_LEN && (
        <div className="mt-2">
          <p className="text-[10px] uppercase tracking-wide font-medium text-gray-400 mb-1">Recently filed for</p>
          <div className="flex flex-wrap gap-1.5">
            {verifiedRecents.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => pick(g)}
                className={`inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-white pl-1 pr-2.5 py-1 text-xs hover:border-blue-400 hover:bg-blue-50 ${TAP_MD}`}
              >
                <GuardThumbnail id={g.id} fullName={g.full_name} photoUrl={g.photo_url} size={20} />
                <span className="font-medium text-gray-800 max-w-[10rem] truncate">{g.full_name}</span>
                {g.guard_code && <span className="font-mono text-gray-400">{g.guard_code}</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {open && (q.trim().length >= MIN_QUERY_LEN || canUseTyped) && !selected && mode !== 'free' && (
        <div className={`${inlineResults ? '' : 'absolute z-30 left-0 right-0'} mt-1 bg-white border border-gray-200 rounded-lg shadow-lg overflow-hidden`}>
          {q.trim().length < MIN_QUERY_LEN ? null : loading ? (
            <p className="px-4 py-3 text-sm text-gray-400">Searching…</p>
          ) : results.length === 0 ? (
            <p className="px-4 py-3 text-sm text-gray-400">
              {searchFailure ?? (fromCache ? 'No saved matches — reconnect to search the full roster.' : 'No matching employees.')}
            </p>
          ) : (
            <>
              {fromCache && (
                <p className="px-4 py-2 text-[11px] font-medium text-amber-700 bg-amber-50 border-b border-amber-100">
                  Offline — showing saved list
                </p>
              )}
              <ul className="max-h-80 overflow-y-auto divide-y divide-gray-50">
                {results.map((r, i) => (
                  <li key={r.id}>
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIdx(i)}
                      onClick={() => pick(r)}
                      className={`w-full text-left px-4 py-2 hover:bg-gray-50 ${TAP_MD} ${
                        i === activeIdx ? 'bg-blue-50' : ''
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <GuardThumbnail id={r.id} fullName={r.full_name} photoUrl={r.photo_url} size={32} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <p className="text-sm font-medium text-gray-900 truncate">
                              {r.full_name || '—'}
                            </p>
                            {(() => {
                              const pill = employeeStatusPill(r.status)
                              return pill ? (
                                <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${pill.className}`}>{pill.label}</span>
                              ) : null
                            })()}
                            {showTrainingBadge && trainingWarnings[r.id] && (
                              <span
                                className="shrink-0 rounded border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800"
                                title={liveTrainingWarningTooltip(trainingWarnings[r.id])}
                                aria-label={liveTrainingWarningTooltip(trainingWarnings[r.id])}
                              >
                                Training gap
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-gray-500 truncate">
                            {r.position || r.detachment_name || ''}
                          </p>
                        </div>
                        {r.guard_code && (
                          <span className="font-mono text-xs text-gray-600 flex-shrink-0">
                            {r.guard_code}
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {canUseTyped && (
            <ul className="border-t border-gray-50">
              <li>
                <button
                  type="button"
                  onMouseEnter={() => setActiveIdx(results.length)}
                  onClick={commitTyped}
                  className={`w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 ${TAP_MD} ${
                    activeIdx === results.length ? 'bg-blue-50' : ''
                  }`}
                >
                  Use &quot;{typedText}&quot; as typed
                </button>
              </li>
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
