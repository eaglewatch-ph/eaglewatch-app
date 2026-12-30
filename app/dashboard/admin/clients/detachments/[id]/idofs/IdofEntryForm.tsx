'use client'

import { photoHref } from '@/lib/storage/media-href'
import { useActionState, useTransition, useState, useRef, useEffect, useDeferredValue, useId, useMemo, useCallback, Fragment } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import type { IdofEntry } from '@/types/master-lists'
import EagerUploader from '@/components/reports/EagerUploader'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import type { LivePost } from '@/lib/post-proposals/types'
import { shouldAskAutoClose } from './auto-close-ask'
import { parseIdofForm } from './parse-idof-form'
import { applySyntheticEndDate, formatCapDate, startPassesSyntheticCap } from './validate-idof'
import { previewIdofChange, type PreviewViewState } from './preview'
import IdofMatchPreview from './IdofMatchPreview'
import IdofPaperTrailChecklist from './IdofPaperTrailChecklist'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { useUnsavedChangesGuard } from './useUnsavedChangesGuard'
import { ACK_BY_NAME_MAX } from '@/lib/idof/confirmed-by-name'
import { idofDateWarnings, type IdofDateField } from './idof-date-warnings'
import { findIdofNumberMatches, type IdofNumberMatchesResult } from './actions'

// Sentinel id for a brand-new (create-mode) draft line — previewIdofChange
// only compares it against the ledger by identity when editingId is set, so
// the exact value doesn't matter, it just needs to be non-empty and never
// collide with a real row id.
const DRAFT_SENTINEL_ID = '__draft__'

const DOW = [
  { ds: 'mon_ds_count', ns: 'mon_ns_count', label: 'Mon' },
  { ds: 'tue_ds_count', ns: 'tue_ns_count', label: 'Tue' },
  { ds: 'wed_ds_count', ns: 'wed_ns_count', label: 'Wed' },
  { ds: 'thu_ds_count', ns: 'thu_ns_count', label: 'Thu' },
  { ds: 'fri_ds_count', ns: 'fri_ns_count', label: 'Fri' },
  { ds: 'sat_ds_count', ns: 'sat_ns_count', label: 'Sat' },
  { ds: 'sun_ds_count', ns: 'sun_ns_count', label: 'Sun' },
] as const

type Shift = 'ds' | 'ns'
const SHIFTS: { key: Shift; title: string; lower: string }[] = [
  { key: 'ds', title: 'Day Shift', lower: 'day shift' },
  { key: 'ns', title: 'Night Shift', lower: 'night shift' },
]

// Sum of one shift's seven count inputs; blank / non-numeric counts as 0.
function sumShift(get: (name: string) => unknown, shift: Shift): number {
  return DOW.reduce((total, d) => {
    const n = Number(get(d[shift]))
    return total + (Number.isFinite(n) ? n : 0)
  }, 0)
}

// A save failure. `field` is the offending input's `name` (validate-idof.ts);
// the form shows the message under that input instead of at the bottom.
type IdofFormState = { error?: string; field?: string; ask?: boolean }

// Hoisted: a fresh object every render would restart the picker's search
// debounce on each keystroke (the form re-renders on every input).
const REPORTER_SEARCH_OPTS = { activeOnly: false }
const RECEIVER_SEARCH_OPTS = { activeOnly: false }

const INLINE_ERROR_FIELDS = new Set([
  'post_assignment', 'request_type', 'post_type', 'request_date', 'start_date', 'end_date', 'hours_per_day',
  'idof_number', 'idof_type', 'remarks', 'reported_date', 'received_date', 'accounting_informed_at', 'accounting_confirmed_at',
  'accounting_confirmed_by_name', 'auto_close_when_ended',
])

// Form fields mirrored into state so the inline hints (and the paper-trail
// checklist) follow the live, uncontrolled inputs.
const LIVE_FIELDS = [
  'request_date', 'start_date', 'reported_date', 'received_date', 'accounting_informed_at', 'accounting_confirmed_at',
  'idof_number', 'idof_type', 'reported_by', 'reported_by_employee_id', 'received_by', 'received_by_employee_id',
] as const
type LiveFieldName = (typeof LIVE_FIELDS)[number]
type LiveValues = Record<LiveFieldName, string>

const NUMBER_LOOKUP_DEBOUNCE_MS = 400

// Desktop layout (lg+): form sections in the left column, the preview and
// checklist in ONE sticky right column. Below lg everything stacks in the
// order set by the `order-*` classes on each section (preview right after the
// count grid, checklist just above Save). A single instance of each, placed
// with CSS only, so ids and aria are never duplicated.
const FORM_LAYOUT =
  'flex flex-col gap-4 max-w-3xl lg:grid lg:max-w-none lg:grid-cols-[minmax(0,48rem)_minmax(16rem,24rem)] lg:gap-x-6 lg:items-start'
const LEFT_COL = 'lg:col-start-1 lg:order-none'
const SIDE_COL =
  'contents lg:block lg:col-start-2 lg:row-start-1 lg:row-span-4 lg:space-y-4 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-2rem)] lg:overflow-y-auto'

const INPUT_BASE = 'w-full border rounded-lg px-3 text-base md:text-sm focus:outline-none focus:ring-2'
const OK_RING = 'border-gray-300 focus:ring-blue-500'
const BAD_RING = 'border-red-500 focus:ring-red-500'

// The form's data PLUS the clicked submit button's own name/value ("Save and add
// another" sends intent=add_another; Save and Enter-in-a-field send no intent,
// because the plain Save button is unnamed and is the form's default button).
// FormData(form, submitter) is what the browser itself does on a native submit;
// engines that predate the 2-arg constructor ignore the argument, so the button's
// pair is appended by hand when it is missing.
function formDataWithSubmitter(form: HTMLFormElement, submitter: HTMLElement | null | undefined): FormData {
  let fd: FormData
  try {
    fd = new FormData(form, submitter ?? undefined)
  } catch {
    fd = new FormData(form)
  }
  if (submitter instanceof HTMLButtonElement && submitter.name && !submitter.disabled
    && !fd.getAll(submitter.name).includes(submitter.value)) {
    fd.append(submitter.name, submitter.value)
  }
  return fd
}

function TodayButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Set ${label} to today`}
      className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium text-blue-600 hover:bg-blue-50 hover:text-blue-700"
      /* tap-ok: a compact text shortcut sitting on the label row; the date input
         beneath it is the full-size tap target and the picker is still there. */
    >
      Today
    </button>
  )
}

interface Props {
  action: (prev: IdofFormState, fd: FormData) => Promise<IdofFormState>
  detachmentId: string
  detachmentName: string
  defaultValues?: Partial<IdofEntry>
  userId: string
  // Resolved display name for `defaultValues.reported_by_employee_id` (edit
  // mode only — the page resolves it via getEmployeeById before render).
  reportedByLabel?: string
  // Where to send the admin after a successful save (e.g. back to the Posts
  // page for a `?fromProposal=` deep link) — already validated by the page
  // via sanitizeNextPath. Carried as a hidden input; the server action
  // re-validates it before redirecting (see app/(auth)/accessibility/new
  // for the same pattern).
  nextPath?: string | null
  // Task 10 — live before-save preview. The site's live posts + full IDOF
  // ledger (both read by the page, degrading to [] on a failed read) and
  // PHT "today", so the preview can recompute comparePostsToIdof on every
  // keystroke without a round trip. `editingId` is the ledger row this form
  // edits (omitted on the create page — a new line has no ledger row yet).
  // `previewFailed` is the page's own read outcome for livePosts/ledger — a
  // signal the form surfaces (a muted "couldn't load" line), not something
  // it can recover from client-side.
  livePosts: LivePost[]
  ledger: IdofEntry[]
  editingId?: string | null
  todayStr: string
  previewFailed: boolean
  // One-tap chips of this detachment's past reporters / receivers (most recent
  // first, deduped, max 6 each — load-paper-trail-suggestions.ts) and the
  // signed-in admin's display name for the "Me" chip (null when unknown).
  reporterSuggestions?: { employeeId: string | null; name: string }[]
  receiverSuggestions?: { employeeId: null; name: string }[]
  currentUserName?: string | null
  // Edit mode: display name of whoever sent this line to Accounting (page: informedByName(row), lib/idof/informed-by.ts);
  // null/omitted when unknown (older rows, system stamps). Shown only while the date still equals the saved one.
  informedBy?: string | null
  // The store's status: the "close automatically when this line ends?" question is asked only for an active store (auto-close-ask.ts).
  storeStatus?: string | null
}

export default function IdofEntryForm({ action, detachmentId, detachmentName, defaultValues = {}, userId, reportedByLabel, nextPath, livePosts, ledger, editingId = null, todayStr, previewFailed, reporterSuggestions, receiverSuggestions, currentUserName, informedBy = null, storeStatus = null }: Props) {
  const [state, formAction] = useActionState<IdofFormState, FormData>(action, {})
  const [isPending, startTransition] = useTransition()
  const dv = defaultValues
  const legacyLink = photoHref(dv.attachment_url)
  // Report-owned rows have exactly one writer — the report's own approve/
  // reject/unapprove flow (see IdofRowActions). The row-actions menu already
  // hides Edit for these, but this form is still directly reachable by URL,
  // so render it read-only too (server-side write guard also lives in
  // updateIdof — see idofs/actions.ts). Provenance is augmentation_report_id,
  // NEVER import_source (which stays NULL on these rows).
  const isReportOwned = !!dv.augmentation_report_id
  // Local list of existing photo URLs the user wants to keep. Render as
  // hidden inputs (name="photo_urls_keep") so the server action sees them.
  // The × button removes a URL from this set; the actual storage object
  // stays orphaned (cheap, and easy to recover from if the user clicks
  // wrong — they can always re-upload).
  const [keptPhotos, setKeptPhotos] = useState<string[]>(dv.photo_urls ?? [])
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; urls: string[] }>({ pending: false, hasError: false, urls: [] })

  // Task 10 — live before-save preview. Inputs stay UNCONTROLLED (defaultValue
  // throughout this form — React 19 form-reset trap); the draft is rebuilt by
  // re-reading the form's own FormData through the SAME parser the server
  // action saves with (parse-idof-form.ts), so the preview can never disagree
  // with what Save actually writes. Skipped entirely for a report-owned row —
  // every field is disabled there anyway, and the preview must never render
  // for it.
  //
  // `hasStartDate: null` is a THIRD state distinct from true/false — "not
  // computed yet" (before the mount effect below runs), so a fresh edit-mode
  // mount (whose defaultValue genuinely has a start_date) doesn't flash the
  // 'no-start-date' message for a frame before the real value is read out of
  // the DOM.
  const formRef = useRef<HTMLFormElement>(null)
  // Unsaved-changes tracking. `dirty` flips true on the FIRST user edit and
  // never back (no revert path today). Every user-driven change goes through
  // markEdited(): form onInput/onChange, the Today buttons and (later) count
  // shortcuts that assign `.value` without events, photo add/remove, and the
  // Reported-by / Received-by picks. recomputeDraft() is deliberately separate
  // and never marks dirty, so mount and prefills start clean. Surfaced as
  // data-dirty on the <form> for tests and for the unsaved-changes warning.
  const [dirty, setDirty] = useState(false)
  const markEdited = useCallback(() => setDirty(true), [])
  // A picker pick: its hidden inputs change from the picker's own state and no DOM event fires, and
  // once `dirty` is already true setDirty(true) bails out with no render, so the post-render
  // syncLive effect would never run. The tick forces a form render after the pick commits.
  const [, setPickTick] = useState(0)
  const onPickerChange = useCallback(() => { setDirty(true); setPickTick((t) => t + 1) }, [])
  // Warns before a reload, an in-app link or browser Back throws the edits away (see the hook).
  const router = useRouter()
  const guard = useUnsavedChangesGuard({
    dirty,
    navigate: (href) => router.push(href),
    replace: (href) => router.replace(href),
    fallbackHref: `/dashboard/admin/clients/detachments/${detachmentId}`, // the Cancel link's target
  })
  const { resume: resumeGuard } = guard
  // The action only comes back here when it did NOT redirect (an error): protection returns.
  useEffect(() => { resumeGuard() }, [state, resumeGuard])
  // Live copy of the fields the date hints / number lookup read. Starts from the
  // saved values; recomputeDraft() and the post-render sync keep it current.
  const [live, setLive] = useState<LiveValues>(() => ({
    request_date: dv.request_date ?? '',
    start_date: dv.start_date ?? '',
    reported_date: dv.reported_date ?? '',
    received_date: dv.received_date ?? '',
    accounting_informed_at: dv.accounting_informed_at ?? '',
    accounting_confirmed_at: dv.accounting_confirmed_at ?? '',
    idof_number: dv.idof_number ?? '',
    idof_type: dv.idof_type ?? '',
    reported_by: dv.reported_by ?? reportedByLabel ?? '',
    reported_by_employee_id: dv.reported_by_employee_id ?? '',
    received_by: dv.received_by ?? '',
    received_by_employee_id: '',
  }))
  const [snapshot, setSnapshot] = useState<{ hasStartDate: boolean | null; draft: IdofEntry | null }>({ hasStartDate: null, draft: null })
  const deferredSnapshot = useDeferredValue(snapshot)

  // Label <-> input links (every control gets one) and per-field save errors.
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`
  // End Date visibility is STICKY: once shown (an initial value, Temporary, or
  // the "Add end date" button) it stays for the life of the form, so clearing
  // the date or a browser's per-segment date editing can never unmount it.
  const [postType, setPostType] = useState<string>(dv.post_type ?? 'permanent')
  // An imported (synthetic-end-date) row always shows End Date, so the admin
  // can see the auto-filled date a moved start date would run into.
  const syntheticCap = editingId != null && dv.synthetic_end_date === true && !!dv.end_date ? dv.end_date : null
  const [endRevealed, setEndRevealed] = useState<boolean>(
    dv.post_type === 'temporary' || syntheticCap != null || !!(dv.synthetic_end_date ? '' : dv.end_date),
  )
  const showEndDate = postType === 'temporary' || endRevealed
  // The typed start date has moved past the auto-filled end date: End Date is then required.
  const [startPastCap, setStartPastCap] = useState<boolean>(() => startPassesSyntheticCap(dv.start_date, syntheticCap ? dv : null))
  // The live End Date input is blank (an imported row's End Date starts blank:
  // blank means "keep the auto-filled one"). Together with startPastCap this is
  // the case validate-idof refuses, and the preview has no valid interval.
  const [endBlank, setEndBlank] = useState<boolean>(() => !(dv.synthetic_end_date ? '' : dv.end_date))
  // Weekly guard totals per shift, re-read from the (uncontrolled) inputs on
  // every recompute so they follow typing, Today-style programmatic sets and
  // the shortcut buttons alike.
  const [totals, setTotals] = useState<{ ds: number; ns: number }>(() => {
    const get = (name: string) => (dv as Record<string, unknown>)[name]
    return { ds: sumShift(get, 'ds'), ns: sumShift(get, 'ns') }
  })
  const focusEndNext = useRef(false)
  useEffect(() => {
    if (focusEndNext.current && endRevealed) {
      focusEndNext.current = false
      const el = formRef.current?.elements.namedItem('end_date')
      if (el instanceof HTMLElement) el.focus()
    }
  }, [endRevealed])
  // Create: a temporary post needs an end date. Edit: only when the row had a
  // REAL one, or the edit turns a non-temporary row into a temporary one
  // (mirrors validateIdof — imported/synthetic or originally-temporary
  // null-end rows stay exempt).
  const hadRealEnd = !!dv.end_date && !dv.synthetic_end_date
  const becomesTemporary = !!dv.post_type && dv.post_type !== 'temporary'
  const endRequired = (postType === 'temporary' && (editingId == null ? !dv.synthetic_end_date : hadRealEnd || (becomesTemporary && !dv.synthetic_end_date))) || startPastCap

  // The returned state whose field error the admin has since edited away.
  const [clearedState, setClearedState] = useState<IdofFormState | null>(null)
  // Inputs that render an inline error line; any other field (or End Date while
  // it is hidden) falls back to the bottom line so no message is ever lost.
  const fieldKnown = !!state.field && INLINE_ERROR_FIELDS.has(state.field) && (state.field !== 'end_date' || showEndDate)
  const errField = fieldKnown && state !== clearedState && !isReportOwned ? state.field! : null
  const inputCls = (name: string) => cn(INPUT_BASE, 'py-2', errField === name ? BAD_RING : OK_RING)
  const selectCls = (name: string) => cn(INPUT_BASE, errField === name ? BAD_RING : OK_RING)
  // A control's accessible description: every helper line currently rendered under it, in
  // reading order: the save error, then the amber date warning, then the static help (callers
  // pass the ids of the help paragraphs they render). Only ids that exist in the DOM are
  // listed, and no ids at all means no aria-describedby attribute.
  const aria = (name: string, ...helpIds: string[]) => {
    const ids = [
      errField === name && state.error ? fid(`${name}-error`) : null,
      (dateWarnings as Record<string, string | undefined>)[name] ? fid(`${name}-hint`) : null,
      ...helpIds,
    ].filter((id): id is string => !!id)
    return {
      ...(errField === name ? { 'aria-invalid': true as const } : {}),
      ...(ids.length > 0 ? { 'aria-describedby': ids.join(' ') } : {}),
    }
  }
  // "Close this store automatically when this line ends?" (T5): shown for a temporary line with an end date that is the store's last. Advisory
  // only; the server decides (save_idof_entry) and re-shows the question (state.ask) when another change made this the last line.
  const askAutoClose = !isReportOwned && (state.ask === true || shouldAskAutoClose({
    ledger, editingId, postType, endDate: snapshot.draft?.end_date ?? (dv.synthetic_end_date ? dv.end_date : null), storeStatus,
  }))
  // "Recorded by" is only true of the SAVED date: editing or clearing it means the save re-stamps the actor.
  const showInformedBy = editingId != null && !!informedBy && !!dv.accounting_informed_at && live.accounting_informed_at === dv.accounting_informed_at
  const fieldError = (name: string) =>
    errField === name && state.error ? (
      <p id={fid(`${name}-error`)} className="text-xs text-red-600 mt-1">{state.error}</p>
    ) : null

  // Paper-trail chips for Received by: "Me" first, then past receivers.
  const receiverChips = useMemo(() => {
    const me = currentUserName
      ? [{ employeeId: null, name: currentUserName, display: `Me (${currentUserName})` }]
      : []
    const rest = (receiverSuggestions ?? []).filter((r) => r.name !== currentUserName)
    return [...me, ...rest]
  }, [currentUserName, receiverSuggestions])

  // Re-read the mirrored fields from the DOM. Returns the previous object when
  // nothing changed, so calling it after every render never loops.
  const syncLive = useCallback(() => {
    const form = formRef.current
    if (!form) return
    const fd = new FormData(form)
    setLive((prev) => {
      let next: LiveValues | null = null
      for (const name of LIVE_FIELDS) {
        const v = fd.get(name)
        const str = typeof v === 'string' ? v : ''
        if (str !== prev[name]) (next ??= { ...prev })[name] = str
      }
      return next ?? prev
    })
  }, [])
  // The pickers' hidden inputs change on render, not on input events.
  useEffect(() => { syncLive() })

  function recomputeDraft() {
    if (!formRef.current) return
    syncLive()
    const fd = new FormData(formRef.current)
    setTotals({ ds: sumShift((n) => fd.get(n), 'ds'), ns: sumShift((n) => fd.get(n), 'ns') })
    // An empty start_date would make parseIdofForm fall back to `today`
    // for it — previewing a start date the admin hasn't actually chosen yet
    // and is very likely about to change. Short-circuit instead of showing
    // a misleading comparison (IdofMatchPreview renders the muted
    // 'no-start-date' line for this).
    const rawStart = (fd.get('start_date') as string | null)?.trim()
    setStartPastCap(startPassesSyntheticCap(rawStart, syntheticCap ? dv : null))
    setEndBlank(!((fd.get('end_date') as string | null) ?? '').trim())
    if (!rawStart) { setSnapshot({ hasStartDate: false, draft: null }); return }
    const parsed = parseIdofForm(fd, detachmentId, todayStr)
    // parseIdofForm's return is the DB payload shape (no id/photo_urls/etc.) —
    // previewIdofChange only reads post_type/request_type/start_date/end_date/
    // the per-weekday counts, plus id for the edit-substitution match, so this
    // cast is safe at the fields actually read (same pattern test-fixtures.ts's
    // idofLine uses for the same reason).
    // Same shaping updateIdof applies on save: an imported row with End Date
    // blank keeps its stored (capped) end date, so the preview must too —
    // otherwise it would count a row the save leaves excluded.
    const shaped = applySyntheticEndDate(parsed, editingId ? dv : null)
    const endDate = 'end_date' in shaped ? shaped.end_date : (dv.end_date ?? null)
    setSnapshot({ hasStartDate: true, draft: { ...parsed, ...shaped, end_date: endDate, id: editingId ?? DRAFT_SENTINEL_ID } as unknown as IdofEntry })
  }

  useEffect(() => {
    if (!isReportOwned) recomputeDraft()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  let previewState: PreviewViewState | null = null
  if (!isReportOwned) {
    if (previewFailed) {
      previewState = { kind: 'failed' }
    } else if (deferredSnapshot.hasStartDate === false) {
      previewState = { kind: 'no-start-date' }
    } else if (deferredSnapshot.hasStartDate === true && deferredSnapshot.draft) {
      previewState = {
        kind: 'ready',
        preview: previewIdofChange({ live: livePosts, ledger, draft: deferredSnapshot.draft, editingId, today: todayStr }),
      }
    }
    // hasStartDate === null → not computed yet (before the mount effect) →
    // previewState stays null → nothing renders, same as the report-owned case.
  }

  // The effective interval is empty: start is past the kept synthetic cap and
  // no real end date is typed. Pause the preview instead of comparing a row
  // that would end before it starts (a failed page read still wins).
  const previewPaused = !isReportOwned && !previewFailed && startPastCap && endBlank

  // Non-blocking date sanity hints (amber, never block Save), from the live values.
  const dateWarnings = useMemo(() => (isReportOwned ? {} : idofDateWarnings(live, todayStr)), [isReportOwned, live, todayStr])
  const dateHint = (name: IdofDateField) =>
    dateWarnings[name] ? (
      <p id={fid(`${name}-hint`)} className="text-xs text-amber-700 mt-1">{dateWarnings[name]}</p>
    ) : null

  // Duplicate IDOF number lookup: debounced, and only the latest request may set
  // state (the effect's cleanup flips `cancelled`, as in the employee picker).
  // The result keeps the number it answers: matches for the previous number must never render
  // next to a newly typed one while the debounce / request is pending.
  const [numberLookup, setNumberLookup] = useState<{ number: string; result: Extract<IdofNumberMatchesResult, { foreign: unknown }> } | null>(null)
  const lookupNumber = live.idof_number.trim()
  const numberMatches = numberLookup && numberLookup.number === lookupNumber ? numberLookup.result : null
  useEffect(() => {
    if (isReportOwned) return
    if (lookupNumber === '') { setNumberLookup(null); return }
    let cancelled = false
    const timer = setTimeout(() => {
      findIdofNumberMatches(detachmentId, lookupNumber, editingId)
        .then((res) => {
          if (cancelled) return
          if ('error' in res) {
            console.warn('[idof-form] IDOF number lookup returned an error')
            setNumberLookup(null)
            return
          }
          setNumberLookup({ number: lookupNumber, result: res })
        })
        .catch(() => {
          if (cancelled) return
          console.warn('[idof-form] IDOF number lookup failed')
          setNumberLookup(null)
        })
    }, NUMBER_LOOKUP_DEBOUNCE_MS)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [isReportOwned, lookupNumber, detachmentId, editingId])

  const numberNotes = numberMatches ? (
    <div id={fid('idof_number-notes')} aria-live="polite" className="space-y-1 mt-1">
      {numberMatches.foreignTotal > 0 && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-800">
          <ul className="space-y-0.5">
            {numberMatches.foreign.map((m) => (
              <li key={m.id}>
                IDOF No. {lookupNumber} is already used on {m.detachmentName}, {m.post || 'an unnamed post'}
                {m.startDate ? `, starting ${formatCapDate(m.startDate)}` : ''}.{' '}
                <Link href={m.href} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium underline')}>View</Link>
              </li>
            ))}
          </ul>
          {numberMatches.foreignTotal > numberMatches.foreign.length && (
            <p className="mt-0.5">+{numberMatches.foreignTotal - numberMatches.foreign.length} more</p>
          )}
        </div>
      )}
      {numberMatches.localTotal > 0 && (
        <p className="text-xs text-gray-600">
          {numberMatches.localTotal === 1
            ? `Also on ${numberMatches.local[0]?.post || 'another post'} here${numberMatches.local[0]?.startDate ? ` (from ${formatCapDate(numberMatches.local[0].startDate)})` : ''}, normal when one IDOF covers several posts.`
            : `Also on ${numberMatches.localTotal} other posts here (latest: ${numberMatches.local[0]?.post || 'another post'}${numberMatches.local[0]?.startDate ? `, from ${formatCapDate(numberMatches.local[0].startDate)}` : ''}), normal when one IDOF covers several posts.`}
        </p>
      )}
    </div>
  ) : null

  // Scroll to and focus the input a save error points at.
  useEffect(() => {
    if (!state.field) return
    const el = formRef.current?.elements.namedItem(state.field)
    if (el instanceof HTMLElement) {
      el.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
      el.focus()
    }
  }, [state])

  function handleFormEdit(e: React.FormEvent<HTMLFormElement>) {
    markEdited()
    recomputeDraft()
    const t = e.target as HTMLInputElement
    if (t.name === 'post_type') {
      setPostType(t.value)
      if (t.value === 'temporary') setEndRevealed(true)
    }
    // Editing the field a save error points at dismisses that error.
    if (errField && t.name === errField) setClearedState(state)
  }

  // Programmatic value change: React doesn't see it, so recompute by hand.
  function setToday(name: string) {
    const el = formRef.current?.elements.namedItem(name)
    if (!(el instanceof HTMLInputElement)) return
    el.value = todayStr
    if (name === 'end_date') setEndRevealed(true)
    if (errField === name) setClearedState(state)
    markEdited()
    recomputeDraft()
  }

  // The uploader reports its (empty) initial list on mount — that is not an
  // edit. Only a change in the number of items (added / removed) is.
  const photoItemCount = useRef(0)
  function handlePhotoItems(items: unknown[]) {
    if (items.length !== photoItemCount.current) markEdited()
    photoItemCount.current = items.length
  }

  // Count-grid shortcuts. The inputs are uncontrolled, so set `.value` on the
  // elements themselves (React sees no event), then do what an edit would:
  // mark dirty and recompute the preview / totals.
  function fillShift(shift: Shift, mode: 'copy' | 'weekdays') {
    const form = formRef.current
    if (!form) return
    const monday = form.elements.namedItem(DOW[0][shift])
    if (!(monday instanceof HTMLInputElement)) return
    const base = monday.value.trim() === '' ? '0' : monday.value
    DOW.forEach((d, i) => {
      if (i === 0) return
      const el = form.elements.namedItem(d[shift])
      if (el instanceof HTMLInputElement) el.value = i >= 5 && mode === 'weekdays' ? '0' : base
    })
    monday.value = base
    markEdited()
    recomputeDraft()
  }

  // Paper-trail checklist: "attach the screenshot" jumps to the upload control
  // (the visible file input; PhotoInput also renders an aria-hidden fallback).
  const uploaderRef = useRef<HTMLDivElement>(null)
  function focusUpload() {
    const el = uploaderRef.current?.querySelector<HTMLInputElement>('input[type="file"]:not([aria-hidden="true"])')
    if (!el) return
    el.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    el.focus()
  }

  function dateLabel(name: string, text: string, required = false) {
    return (
      <div className="flex items-center justify-between gap-2 mb-1">
        <label htmlFor={fid(name)} className="block text-sm font-medium text-gray-700">{text}{required ? ' *' : ''}</label>
        {!isReportOwned && <TodayButton label={text} onClick={() => setToday(name)} />}
      </div>
    )
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (photoState.hasError) return
    if (photoState.pending) return
    const fd = formDataWithSubmitter(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter)
    // Whether the guard's history entry is on top: the action then redirects with replace instead of push, so
    // Back from the destination does not show the form twice (read before suspend() changes the mode).
    fd.set('history', guard.historyMode())
    // No prompt while the save is in flight; a successful save redirects, a failed one re-arms (effect above).
    guard.suspend()
    startTransition(() => { formAction(fd) })
  }

  return (
    // Wired to BOTH events: onInput catches every keystroke/spinner tick on
    // the number inputs in real time, while onChange is the one that fires
    // reliably for the <select> fields (Post Type / Request Type) and the
    // native date pickers — some browsers don't emit 'input' for those.
    <>
    <form ref={formRef} data-dirty={dirty ? 'true' : 'false'} onSubmit={handleSubmit} onChange={handleFormEdit} onInput={handleFormEdit} className={FORM_LAYOUT}>
      {nextPath && <input type="hidden" name="next" value={nextPath} />}
      {isReportOwned && (
        <div className={cn(LEFT_COL, 'rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2.5 flex items-start justify-between gap-3')}>
          <div>
            <p className="text-sm font-medium text-indigo-900">From augmentation report</p>
            <p className="text-xs text-indigo-700 mt-0.5">
              This entry was materialized by an approved augmentation report and is read-only here.
              Make changes from the report queue instead.
            </p>
          </div>
          <Link
            href="/dashboard/admin/clients/idof/augmentation"
            className={cn(TAP_MD, 'inline-flex items-center shrink-0 px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded hover:bg-indigo-700 whitespace-nowrap')}
          >
            Edit via report →
          </Link>
        </div>
      )}
      <fieldset disabled={isReportOwned} className={cn(LEFT_COL, 'order-1 space-y-4 border-0 p-0 m-0 min-w-0')}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2">
          <label htmlFor={fid('detachment')} className="block text-sm font-medium text-gray-700 mb-1">Detachment</label>
          <input id={fid('detachment')} type="text" value={detachmentName} disabled
            className={cn(TAP_MD, 'w-full border border-gray-200 bg-gray-50 rounded-lg px-3 py-2 text-base md:text-sm text-gray-600')} />
        </div>

        <div>
          <label htmlFor={fid('post_assignment')} className="block text-sm font-medium text-gray-700 mb-1">Post Assignment *</label>
          <input id={fid('post_assignment')} type="text" name="post_assignment" required defaultValue={dv.post_assignment ?? ''}
            placeholder="e.g. Building Bravo DS" {...aria('post_assignment')}
            className={cn(TAP_MD, inputCls('post_assignment'))} />
          {fieldError('post_assignment')}
        </div>

        <div>
          <label htmlFor={fid('request_type')} className="block text-sm font-medium text-gray-700 mb-1">Request Type *</label>
          <select id={fid('request_type')} name="request_type" required defaultValue={dv.request_type ?? 'increase'}
            {...aria('request_type')} className={cn(TAP_SELECT_MD, selectCls('request_type'))}>
            <option value="increase">Increase</option>
            <option value="decrease">Decrease</option>
          </select>
          {fieldError('request_type')}
        </div>

        <div>
          <label htmlFor={fid('post_type')} className="block text-sm font-medium text-gray-700 mb-1">Post Type *</label>
          <select id={fid('post_type')} name="post_type" required defaultValue={dv.post_type ?? 'permanent'}
            {...aria('post_type')} className={cn(TAP_SELECT_MD, selectCls('post_type'))}>
            <option value="permanent">Permanent</option>
            <option value="temporary">Temporary</option>
          </select>
          {fieldError('post_type')}
        </div>

        <div>
          {dateLabel('request_date', 'Request Date')}
          <input id={fid('request_date')} type="date" name="request_date" defaultValue={dv.request_date ?? ''}
            {...aria('request_date')} className={cn(TAP_MD, inputCls('request_date'))} />
          {fieldError('request_date')}
          {dateHint('request_date')}
        </div>

        <div>
          {dateLabel('start_date', 'Start Date', true)}
          <input id={fid('start_date')} type="date" name="start_date" required defaultValue={dv.start_date ?? ''}
            {...aria('start_date')} className={cn(TAP_MD, inputCls('start_date'))} />
          {fieldError('start_date')}
          {dateHint('start_date')}
        </div>

        {!showEndDate && !isReportOwned && (
          <div className="flex items-end">
            <button type="button"
              onClick={() => { focusEndNext.current = true; setEndRevealed(true) }}
              className={cn(TAP_MD, 'inline-flex items-center px-1 text-sm font-medium text-blue-700 hover:underline')}>
              Add end date
            </button>
          </div>
        )}

        {showEndDate && (
          <div>
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <label htmlFor={fid('end_date')} className="block text-sm font-medium text-gray-700">
                End Date{endRequired ? ' *' : ''}
              </label>
              {dv.import_source && (
                <span className="inline-flex items-center rounded-full bg-slate-100 text-slate-600 px-2 py-0.5 text-[11px] font-normal">
                  Historical (from sheet)
                </span>
              )}
              {dv.augmentation_report_id && (
                <span className="inline-flex items-center rounded-full bg-indigo-100 text-indigo-700 px-2 py-0.5 text-[11px] font-normal">
                  From augmentation report
                </span>
              )}
            </div>
            <input id={fid('end_date')} type="date" name="end_date" required={endRequired}
              defaultValue={dv.synthetic_end_date ? '' : (dv.end_date ?? '')}
              {...aria('end_date', ...(postType !== 'temporary' ? [fid('end_date-help')] : []), ...(dv.synthetic_end_date ? [fid('end_date-synth')] : []))} className={cn(TAP_MD, inputCls('end_date'))} />
            {fieldError('end_date')}
            {postType !== 'temporary' && (
              <p id={fid('end_date-help')} className="text-xs text-gray-500 mt-1">Only for a permanent post that has ended.</p>
            )}
            {dv.synthetic_end_date && (
              <p id={fid('end_date-synth')} className="text-xs text-gray-500 mt-1">
                {syntheticCap
                  ? `Auto-filled end date: ${formatCapDate(syntheticCap)} — leave blank to keep it, or enter the real end date.`
                  : 'The original end date was synthesized during import — enter the real date if known. Leave blank to keep the synthesized one.'}
              </p>
            )}
          </div>
        )}

        {askAutoClose && (
          <fieldset className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2" aria-describedby={fid('auto_close_when_ended-help')}>
            <legend className="px-1 text-sm font-medium text-gray-800">Close this store automatically when this line ends? *</legend>
            <div className="flex flex-col gap-1 sm:flex-row sm:gap-6">
              <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-gray-800')}>
                {/* tap-ok: the wrapping <label> (TAP_MD) is the 44px target */}
                <input type="radio" name="auto_close_when_ended" value="yes" required defaultChecked={dv.auto_close_when_ended === true} />
                Yes, close it automatically a few days after this line ends
              </label>
              <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-gray-800')}>
                {/* tap-ok: the wrapping <label> (TAP_MD) is the 44px target */}
                <input type="radio" name="auto_close_when_ended" value="no" required defaultChecked={dv.auto_close_when_ended === false} />
                No, keep the store open
              </label>
            </div>
            <p id={fid('auto_close_when_ended-help')} className="text-xs text-gray-600 mt-1">
              The store is closed 3 days after the last day, once no guards are posted. Your answer is shown on the Anomalies page.
            </p>
            {fieldError('auto_close_when_ended')}
          </fieldset>
        )}

        <div>
          <label htmlFor={fid('hours_per_day')} className="block text-sm font-medium text-gray-700 mb-1">Number of Hours</label>
          <input id={fid('hours_per_day')} type="number" name="hours_per_day" min="0" step="0.25" defaultValue={dv.hours_per_day ?? 12}
            {...aria('hours_per_day')} className={cn(TAP_MD, inputCls('hours_per_day'))} />
          {fieldError('hours_per_day')}
        </div>

        <div>
          <label htmlFor={fid('idof_number')} className="block text-sm font-medium text-gray-700 mb-1">IDOF Number</label>
          <input id={fid('idof_number')} type="text" name="idof_number" defaultValue={dv.idof_number ?? ''}
            {...aria('idof_number', ...(numberMatches ? [fid('idof_number-notes')] : []))} className={cn(TAP_MD, inputCls('idof_number'))} />
          {fieldError('idof_number')}
          {numberNotes}
        </div>

        <div>
          <label htmlFor={fid('idof_type')} className="block text-sm font-medium text-gray-700 mb-1">IDOF Type</label>
          <select id={fid('idof_type')} name="idof_type" defaultValue={dv.idof_type ?? ''}
            {...aria('idof_type')} className={cn(TAP_SELECT_MD, selectCls('idof_type'))}>
            <option value="">— Select —</option>
            <option value="text">Text</option>
            <option value="viber">Viber</option>
            <option value="email">Email</option>
            <option value="logbook">Logbook</option>
            <option value="form">Form</option>
          </select>
          {fieldError('idof_type')}
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-sm font-medium text-gray-700">Guard counts per day</p>
        {/* The Total column shows from sm up: on a phone the seven day inputs need its width, and the
            combined line under the grid already shows each shift's total. */}
        <div className="grid grid-cols-[auto_repeat(7,minmax(0,1fr))] sm:grid-cols-[auto_repeat(7,minmax(0,1fr))_auto] gap-2 items-center">
          <span className="text-xs font-medium text-gray-500"></span>
          {DOW.map(({ label }) => (
            <span key={label} className="text-xs font-medium text-gray-500 text-center">{label}</span>
          ))}
          <span className="hidden sm:block text-xs font-medium text-gray-500 text-center pl-1">Total</span>
          {SHIFTS.map(({ key, title, lower }) => (
            <Fragment key={key}>
              <span className="text-xs font-semibold text-gray-700 pr-2">{title}</span>
              {DOW.map((d) => (
                <input key={d[key]} type="number" name={d[key]} min="0" aria-label={`${d.label} ${lower}`}
                  defaultValue={(dv as Record<string, number | undefined>)[d[key]] ?? 0}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-md px-2 py-1.5 text-base md:text-sm text-center focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              ))}
              <span className="hidden sm:block text-sm font-semibold text-gray-700 text-center pl-1 tabular-nums">
                <span className="sr-only">{title} weekly total: </span>{totals[key]}
              </span>
            </Fragment>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {SHIFTS.map(({ key, title }) => (
            <div key={key} className="flex flex-wrap items-center gap-1">
              <span className="text-xs font-semibold text-gray-700 pr-1">{title}:</span>
              <button type="button" disabled={isReportOwned} onClick={() => fillShift(key, 'copy')}
                aria-label={`Copy Monday to all days (${title})`}
                className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium text-blue-600 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-50 disabled:pointer-events-none"
                /* tap-ok: compact text shortcut under the count grid, like the Today buttons; the count inputs are the full-size targets. */
              >
                Copy Monday to all days
              </button>
              <button type="button" disabled={isReportOwned} onClick={() => fillShift(key, 'weekdays')}
                aria-label={`Weekdays only (${title})`}
                className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium text-blue-600 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-50 disabled:pointer-events-none"
                /* tap-ok: compact text shortcut under the count grid, like the Today buttons; the count inputs are the full-size targets. */
              >
                Weekdays only
              </button>
            </div>
          ))}
        </div>
        <p className="text-xs text-gray-600">
          Combined weekly total: <span className="font-semibold tabular-nums">{totals.ds + totals.ns}</span>
          <span className="text-gray-500"> (Day {totals.ds} + Night {totals.ns})</span>
        </p>
      </div>
      </fieldset>

      {/* Right column at lg+ (sticky, scrolls on its own when taller than the
          viewport); below lg this wrapper is display:contents and each child
          takes its place in the stacked order. */}
      {!isReportOwned && (
        <div className={SIDE_COL}>
          <div className="order-2 lg:order-none empty:hidden">
            {previewPaused ? (
              <p role="status" aria-live="polite" className="text-xs text-gray-500">
                Preview paused: the start date is after this imported row&apos;s auto-filled end date. Enter an end date or move the start back.
              </p>
            ) : (
              previewState && <IdofMatchPreview state={previewState} />
            )}
          </div>
          <IdofPaperTrailChecklist
            className="order-4 lg:order-none"
            state={{
              idofNumber: live.idof_number,
              reportedBy: live.reported_by || live.reported_by_employee_id,
              reportedDate: live.reported_date,
              receivedBy: live.received_by || live.received_by_employee_id,
              receivedDate: live.received_date,
              photoCount: keptPhotos.length + photoState.urls.length,
              accountingInformed: live.accounting_informed_at,
              idofType: live.idof_type,
            }}
            onAttachPhoto={focusUpload}
          />
        </div>
      )}

      <fieldset disabled={isReportOwned} className={cn(LEFT_COL, 'order-3 space-y-4 border-0 p-0 m-0 min-w-0')}>
      <div>
        <label htmlFor={fid('remarks')} className="block text-sm font-medium text-gray-700 mb-1">Remarks</label>
        <textarea id={fid('remarks')} name="remarks" rows={3}
          defaultValue={dv.remarks ?? ''}
          placeholder="Notes about this IDOF (optional)"
          {...aria('remarks')}
          className={cn(TAP_MD, inputCls('remarks'))} />
        {fieldError('remarks')}
      </div>

      <div className="space-y-2 pt-2 border-t border-gray-100">
        <p className="text-sm font-medium text-gray-700">Paper trail</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="sm:col-span-2">
            <label htmlFor={fid('reported_by')} className="block text-sm font-medium text-gray-700 mb-1">Reported by</label>
            <EmployeePicker
              name="reported_by_employee_id"
              freeTextName="reported_by"
              inputId={fid('reported_by')}
              defaultValue={dv.reported_by_employee_id ?? undefined}
              defaultLabel={reportedByLabel}
              defaultFreeText={dv.reported_by ?? undefined}
              searchOpts={REPORTER_SEARCH_OPTS}
              onChange={onPickerChange}
              suggestions={reporterSuggestions}
              suggestionsLabel="Reported before"
              placeholder="Search employee or type a name"
            />
          </div>

          <div>
            {dateLabel('reported_date', 'Reported date')}
            <input id={fid('reported_date')} type="date" name="reported_date" defaultValue={dv.reported_date ?? ''}
              {...aria('reported_date')} className={cn(TAP_MD, inputCls('reported_date'))} />
            {fieldError('reported_date')}
            {dateHint('reported_date')}
          </div>

          <div className="sm:col-span-2">
            <label htmlFor={fid('received_by')} className="block text-sm font-medium text-gray-700 mb-1">Received by</label>
            {/* received_by has no employee-id column: the picker's id input is
                named received_by_employee_id (ignored by parseIdofForm) and the
                text lands in received_by. */}
            <EmployeePicker
              name="received_by_employee_id"
              freeTextName="received_by"
              inputId={fid('received_by')}
              defaultFreeText={dv.received_by ?? undefined}
              searchOpts={RECEIVER_SEARCH_OPTS}
              onChange={onPickerChange}
              suggestions={receiverChips}
              suggestionsLabel="Received before"
              placeholder="Search employee or type a name"
            />
          </div>

          <div>
            {dateLabel('received_date', 'Received date')}
            <input id={fid('received_date')} type="date" name="received_date" defaultValue={dv.received_date ?? ''}
              {...aria('received_date')} className={cn(TAP_MD, inputCls('received_date'))} />
            {fieldError('received_date')}
            {dateHint('received_date')}
          </div>

          {/* The two accounting steps are a pair on their own row so they read as two steps, not one field. */}
          <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              {dateLabel('accounting_informed_at', 'Sent to Accounting')}
              <input id={fid('accounting_informed_at')} type="date" name="accounting_informed_at" defaultValue={dv.accounting_informed_at ?? ''}
                {...aria('accounting_informed_at', fid('accounting_informed_at-help'), ...(showInformedBy ? [fid('accounting_informed_at-by')] : []))} className={cn(TAP_MD, inputCls('accounting_informed_at'))} />
              {fieldError('accounting_informed_at')}
              <p id={fid('accounting_informed_at-help')} className="text-xs text-gray-500 mt-1">The day you told Accounting about this IDOF.</p>
              {showInformedBy && <p id={fid('accounting_informed_at-by')} className="text-xs text-gray-500 mt-1">Recorded by {informedBy}</p>}
            </div>

            <div>
              {dateLabel('accounting_confirmed_at', 'Accounting acknowledged')}
              <input id={fid('accounting_confirmed_at')} type="date" name="accounting_confirmed_at" defaultValue={dv.accounting_confirmed_at ?? ''}
                {...aria('accounting_confirmed_at', fid('accounting_confirmed_at-help'))} className={cn(TAP_MD, inputCls('accounting_confirmed_at'))} />
              {fieldError('accounting_confirmed_at')}
              <p id={fid('accounting_confirmed_at-help')} className="text-xs text-gray-500 mt-1">The day Accounting replied that they received it.</p>
              {dateHint('accounting_confirmed_at')}
              <label htmlFor={fid('accounting_confirmed_by_name')} className="block text-sm font-medium text-gray-700 mt-3 mb-1">Acknowledged by</label>
              <input id={fid('accounting_confirmed_by_name')} type="text" name="accounting_confirmed_by_name" maxLength={ACK_BY_NAME_MAX}
                defaultValue={dv.accounting_confirmed_by_name ?? ''} placeholder="Accounting staff name" autoComplete="off"
                {...aria('accounting_confirmed_by_name', fid('accounting_confirmed_by_name-help'))} className={cn(TAP_MD, inputCls('accounting_confirmed_by_name'))} />
              {fieldError('accounting_confirmed_by_name')}
              <p id={fid('accounting_confirmed_by_name-help')} className="text-xs text-gray-500 mt-1">Who at Accounting replied (optional). Cleared if you clear the acknowledged date.</p>
            </div>
          </div>
        </div>
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">IDOF Photos</label>
        <p id={fid('photo_urls-help')} className="text-xs text-gray-500 mb-2">
          Upload one or more supporting photos (scan, Viber screenshot, etc.). You can add more later by editing this entry.
        </p>

        {/* Existing photos — keep / remove via the × button. Hidden inputs
            tell the server which to retain on save. */}
        {keptPhotos.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 mb-3">
            {keptPhotos.map((url) => {
              const isImage = !/\.(pdf|docx?)$/i.test(url)
              const link = photoHref(url)
              return (
                <div key={url} className="relative border border-gray-200 rounded-md overflow-hidden bg-gray-50">
                  {link === null ? (
                    <div className="flex items-center justify-center h-24 text-xs text-muted-foreground">No photo</div>
                  ) : isImage ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <a href={link} target="_blank" rel="noopener noreferrer"
                      className={cn(TAP_MD, 'inline-flex items-center')}>
                      <img src={link} alt="IDOF photo" className="w-full h-24 object-cover" />
                    </a>
                  ) : (
                    <a href={link} target="_blank" rel="noopener noreferrer"
                      className={cn(TAP_MD, 'flex items-center justify-center h-24 text-xs text-blue-700 hover:underline')}>
                      View file
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={() => { markEdited(); setKeptPhotos((prev) => prev.filter((u) => u !== url)) }}
                    className="absolute top-1 right-1 w-5 h-5 rounded-full bg-white/90 border border-gray-300 text-gray-700 text-xs leading-none shadow hover:bg-red-50 hover:border-red-300 hover:text-red-600"
                    aria-label="Remove photo"
                    title="Remove this photo"
                    /* tap-ok: TAP_ICON_MD would land here, but it's a 20px
                       badge pinned absolute top-1 right-1 on a 96px-tall
                       photo thumbnail in a 2-up (sm:3, md:4) grid with only
                       gap-2 between cards — 44px would spill off the card and
                       overlap the next thumbnail's own remove button. */
                  >
                    ×
                  </button>
                  <input type="hidden" name="photo_urls_keep" value={url} />
                </div>
              )
            })}
          </div>
        )}

        <div ref={uploaderRef}>
          <EagerUploader
            name="photo_urls" multiple
            folder="idof" userId={userId}
            accept="image/*,application/pdf" capture={undefined}
            label="Photos / attachments (images or PDF)"
            onStateChange={setPhotoState}
            onItemsChange={handlePhotoItems}
            describedBy={aria('photo_urls', fid('photo_urls-help'))['aria-describedby']}
          />
        </div>

        {/* Legacy single-attachment field — kept for back-compat with old
            IDOF rows. New uploads should go through Photos above. */}
        {legacyLink && (
          <p className="text-xs text-gray-500 mt-2">
            Legacy attachment: <a href={legacyLink} target="_blank" rel="noreferrer" className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-600 hover:underline')}>View</a>
          </p>
        )}
      </div>

      </fieldset>

      <fieldset disabled={isReportOwned} className={cn(LEFT_COL, 'order-5 space-y-4 border-0 p-0 m-0 min-w-0')}>
      {state?.error && !fieldKnown && (
        <p className="text-sm text-red-600">{state.error}</p>
      )}

      <div className="flex gap-3 pt-4 border-t border-gray-100">
        {!isReportOwned && (
          <button type="submit" disabled={isPending || photoState.pending || photoState.hasError}
            className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}>
            {isPending ? 'Saving…' : photoState.pending ? 'Finishing upload…' : 'Save'}
          </button>
        )}
        {/* Create mode only. After Save in the DOM so Enter in a field (the form's default button)
            stays a plain Save. Same guards as Save: both are blocked by the photo upload state. */}
        {!isReportOwned && editingId == null && (
          <button type="submit" name="intent" value="add_another" disabled={isPending || photoState.pending || photoState.hasError}
            className={cn(TAP_MD, 'px-4 py-2 bg-white text-gray-700 text-sm font-medium rounded-lg border border-gray-300 hover:bg-gray-50 disabled:opacity-50')}>
            Save and add another
          </button>
        )}
        <Link href={`/dashboard/admin/clients/detachments/${detachmentId}`}
          className={cn(TAP_MD, 'inline-flex items-center px-4 py-2 text-sm text-gray-600 hover:text-gray-900')}>
          {isReportOwned ? 'Back' : 'Cancel'}
        </Link>
      </div>
      </fieldset>
    </form>
    <ConfirmActionDialog
      open={guard.promptOpen}
      onOpenChange={guard.onPromptOpenChange}
      title="Discard your changes?"
      description="What you entered on this form has not been saved."
      confirmLabel="Discard"
      onConfirm={guard.discard}
    />
    </>
  )
}
