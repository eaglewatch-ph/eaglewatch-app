'use client'

// The supervisor's Beyond 12 Hours / Unmanned Post report: ONE record in two stages (Initial -> Final). Serves the portal page (new) and
// the reports-area edit page. Dates beside the clock times are SUGGESTED (night shifts cross midnight) and never rewritten once the
// supervisor touches them. "Save as Final" is checked here first (missingFinal) so a report that cannot be Final never reaches the
// phone's queue. Online saves and the offline queue share one id per attempt: it is the new report's client_submission_id and an
// edit's op id, so a replay is recognised by the database.

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Textarea } from '@/components/ui/textarea'
import WarningBanner from '@/components/WarningBanner'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import ClockField from './ClockField'
import RecalledGuardSearch, { type PickedGuard } from './RecalledGuardSearch'
import { fileBeyond12, updateBeyond12 } from '@/lib/beyond-12/actions'
import type { Beyond12ActionState } from '@/lib/beyond-12/action-types'
import { defaultRecalledDutyEnd, durationLabel, suggestDate, type ClockField as ClockKey, type SuggestContext } from '@/lib/beyond-12/clock'
import { toReportPayload } from '@/lib/beyond-12/form-data'
import { beyond12FieldLabel, beyond12InputName } from '@/lib/beyond-12/labels'
import { BEYOND_12_LIST_PATH } from '@/lib/beyond-12/paths'
import { inconsistentFields, missingFinal, problemsAtInitial, RECALL_FIELDS, saysNoGuardRecalled } from '@/lib/beyond-12/validate'
import type { Beyond12Report, Beyond12ReportType, Beyond12Shift, Beyond12Stage } from '@/lib/beyond-12/types'
import { isoToPhtLocal, phtLocalToIso } from '@/lib/datetime/pht'
import { shellFreshNote, useShellFreshToday } from '@/lib/datetime/use-shell-fresh-today'
import { draftKey, isPristine } from '@/lib/forms/draft-storage'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { redirectUrlFromDigest } from '@/lib/http/redirect-digest'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import type { QueueItem } from '@/lib/offline/queue'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'

const FORM_ID = 'beyond-12-supervisor'
const inputCls =
  'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 aria-[invalid=true]:border-red-500'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>
type RosterGuard = { id: string; full_name: string; guard_code: string | null }

/** The editable fields of a saved report, as the edit page hands them over (ISO instants as stored). */
export type Beyond12EditValues = {
  id: string
  /** The raw database string: sent back untouched (never through Date). */
  updated_at: string
  stage: Beyond12Stage
  report_type: Beyond12ReportType
  guard_id: string | null
  guard_name: string | null
  incident_date: string
  shift: Beyond12Shift | null
  post_assigned: string | null
  reason: string | null
  regular_end_at: string | null
  time_out_at: string | null
  recalled_guard_id: string | null
  recalled_guard_name: string | null
  recalled_at: string | null
  recalled_time_in_at: string | null
  recalled_duty_end_at: string | null
  unmanned_from_at: string | null
  hazard_pay: boolean | null
  reported_by_name: string | null
  no_guard_recalled: boolean
}

const CLOCKS = ['regular_end', 'time_out', 'recalled_at', 'recalled_time_in', 'recalled_duty_end', 'unmanned_from'] as const
type ClockName = (typeof CLOCKS)[number]
type Clock = { date: string; time: string; dateEdited: boolean; timeEdited: boolean }
const BLANK_CLOCK: Clock = { date: '', time: '', dateEdited: false, timeEdited: false }

type State = {
  reportType: Beyond12ReportType
  incidentDate: string
  guardId: string
  shift: '' | Beyond12Shift
  post: string
  reason: string
  /** "Was a replacement guard called?" answered No (Beyond 12 only). */
  noRecall: boolean
  /** "Why did the guard stay longer?": apart from `reason`, so switching back to Yes never sends it. */
  stayReason: string
  hazard: '' | 'yes' | 'no'
  reportedBy: string
  recalled: PickedGuard | null
  times: Record<ClockName, Clock>
}

const instant = (c: Clock): string | null => (c.date && c.time ? phtLocalToIso(`${c.date}T${c.time}`) : null)

/** Fills the dates (and the recalled guard's duty end) the supervisor has not set by hand, in dependency order. */
function applySuggestions(s: State): State {
  const order: ClockName[] =
    s.reportType === 'unmanned_post' ? ['unmanned_from', 'recalled_time_in'] : ['regular_end', 'time_out', 'recalled_at', 'recalled_time_in', 'recalled_duty_end']
  const times = { ...s.times }
  const ctx = (): SuggestContext => ({
    reportType: s.reportType,
    incidentDate: s.incidentDate,
    shift: s.shift || null,
    regularEndAt: instant(times.regular_end),
    recalledAt: instant(times.recalled_at),
    recalledTimeInAt: instant(times.recalled_time_in),
    unmannedFromAt: instant(times.unmanned_from),
  })
  for (const key of order) {
    let c = times[key]
    if (key === 'recalled_duty_end' && !c.timeEdited && !c.dateEdited) {
      const end = instant(times.regular_end)
      if (end) {
        const local = isoToPhtLocal(defaultRecalledDutyEnd(end))
        c = { ...c, date: local.slice(0, 10), time: local.slice(11, 16) }
        times[key] = c
        continue // the default is a whole instant (regular end + 12 h): its date is not re-suggested
      }
    }
    if (c.dateEdited) continue
    if (!c.time) { if (c.date) times[key] = { ...c, date: '' }; continue }
    const date = suggestDate(key as ClockKey, c.time, ctx())
    if (date && date !== c.date) times[key] = { ...c, date }
  }
  return { ...s, times }
}

function initialState(args: { initial?: Beyond12EditValues; todayPht: string; defaultReportedBy: string }): State {
  const { initial, todayPht, defaultReportedBy } = args
  const times = Object.fromEntries(CLOCKS.map((k) => [k, { ...BLANK_CLOCK }])) as Record<ClockName, Clock>
  if (initial) {
    const at: Record<ClockName, string | null> = {
      regular_end: initial.regular_end_at, time_out: initial.time_out_at, recalled_at: initial.recalled_at,
      recalled_time_in: initial.recalled_time_in_at, recalled_duty_end: initial.recalled_duty_end_at, unmanned_from: initial.unmanned_from_at,
    }
    for (const k of CLOCKS) {
      const local = isoToPhtLocal(at[k])
      // A saved report keeps exactly the dates it was saved with.
      if (local) times[k] = { date: local.slice(0, 10), time: local.slice(11, 16), dateEdited: true, timeEdited: true }
    }
    const noRecall = saysNoGuardRecalled(initial)
    return {
      reportType: initial.report_type, incidentDate: initial.incident_date, guardId: initial.guard_id ?? '', shift: initial.shift ?? '',
      post: initial.post_assigned ?? '', reason: noRecall ? '' : (initial.reason ?? ''), noRecall, stayReason: noRecall ? (initial.reason ?? '') : '', hazard: initial.hazard_pay === null ? '' : initial.hazard_pay ? 'yes' : 'no',
      reportedBy: initial.reported_by_name ?? '',
      recalled: initial.recalled_guard_id ? { id: initial.recalled_guard_id, label: initial.recalled_guard_name ?? 'Selected guard' } : null,
      times,
    }
  }
  return { reportType: 'beyond_12_hours', incidentDate: todayPht, guardId: '', shift: '', post: '', reason: '', noRecall: false, stayReason: '', hazard: '', reportedBy: defaultReportedBy, recalled: null, times }
}

/** Draft snapshot: only what the supervisor typed (defaults are blank), so an untouched form never stores a draft. */
function toSnapshot(s: State, defaults: State): Record<string, unknown> {
  const snap: Record<string, unknown> = {
    reportType: s.reportType === defaults.reportType ? '' : s.reportType,
    incidentDate: s.incidentDate === defaults.incidentDate ? '' : s.incidentDate,
    guardId: s.guardId, shift: s.shift, post: s.post, reason: s.reason, hazard: s.hazard,
    noRecall: s.noRecall ? 'yes' : '', stayReason: s.stayReason,
    reportedBy: s.reportedBy === defaults.reportedBy ? '' : s.reportedBy,
    recalledId: s.recalled?.id ?? '', recalledLabel: s.recalled?.label ?? '',
  }
  for (const k of CLOCKS) {
    const c = s.times[k]
    snap[`${k}_time`] = c.timeEdited ? c.time : ''
    snap[`${k}_date`] = c.dateEdited ? c.date : ''
  }
  // The default date is today's, so it is left blank only while nothing else is typed (an untouched form stores no draft). Once the
  // supervisor has typed anything, the actual incident day is kept: a restore on a later day must not move the report (or the clock
  // dates suggested from it) to that day.
  if (snap.incidentDate === '' && !isPristine(snap)) snap.incidentDate = s.incidentDate
  return snap
}

function fromSnapshot(snap: Record<string, unknown>, base: State): State {
  const str = (k: string, fallback = ''): string => (typeof snap[k] === 'string' && snap[k] !== '' ? (snap[k] as string) : fallback)
  const times = { ...base.times }
  for (const k of CLOCKS) {
    const time = str(`${k}_time`)
    const date = str(`${k}_date`)
    times[k] = { time, date, timeEdited: time !== '', dateEdited: date !== '' }
  }
  const type = str('reportType', base.reportType)
  return applySuggestions({
    reportType: type === 'unmanned_post' ? 'unmanned_post' : 'beyond_12_hours',
    // A stored draft is never pristine, so toSnapshot kept its real date: a blank one was cleared by the supervisor and stays blank
    // (the "Needed to save this report" note asks for it), never refilled with the reopening day's date (R8-W1).
    incidentDate: typeof snap.incidentDate === 'string' ? snap.incidentDate : base.incidentDate,
    guardId: str('guardId'), shift: str('shift') === 'day' ? 'day' : str('shift') === 'night' ? 'night' : '',
    post: str('post'), reason: str('reason'), noRecall: str('noRecall') === 'yes', stayReason: str('stayReason'), hazard: str('hazard') === 'yes' ? 'yes' : str('hazard') === 'no' ? 'no' : '',
    reportedBy: str('reportedBy', base.reportedBy),
    recalled: str('recalledId') ? { id: str('recalledId'), label: str('recalledLabel', 'Selected guard') } : null,
    times,
  })
}

/** The report as `missingFinal` reads it, from the submitted fields (same mapper the server uses). */
function reportFromForm(fd: FormData, stage: Beyond12Stage): Beyond12Report {
  const p = toReportPayload(fd)
  const text = (k: string): string | null => (typeof p[k] === 'string' ? (p[k] as string) : null)
  return {
    report_type: p.report_type === 'unmanned_post' ? 'unmanned_post' : 'beyond_12_hours',
    stage,
    guard_id: text('guard_id'), guard_name: null, detachment_name: null,
    incident_date: text('incident_date') ?? '',
    shift: p.shift === 'day' || p.shift === 'night' ? p.shift : null,
    post_assigned: text('post_assigned'), reason: text('reason'),
    regular_end_at: text('regular_end_at'), time_out_at: text('time_out_at'),
    recalled_guard_id: text('recalled_guard_id'), recalled_guard_name: null,
    recalled_at: text('recalled_at'), recalled_time_in_at: text('recalled_time_in_at'), recalled_duty_end_at: text('recalled_duty_end_at'),
    unmanned_from_at: text('unmanned_from_at'),
    hazard_pay: typeof p.hazard_pay === 'boolean' ? p.hazard_pay : null,
    reported_by_name: text('reported_by_name'),
    no_guard_recalled: p.no_guard_recalled === true,
  }
}

type FormProps = {
  mode: 'new' | 'edit'
  detachmentId: string
  detachmentName: string
  userId: string
  rosterGuards: RosterGuard[]
  defaultReportedBy: string
  initial?: Beyond12EditValues
  todayPht: string
  /** The server render's clock (getRequestNow()). A shell saved offline carries an old `todayPht`; with this the default date is
   *  corrected after mount from the phone's clock (useShellFreshToday). Needed for mode 'new'; the edit page keeps a saved date. */
  nowMs?: number
}

/** Keyed by site and report: the same mounted form never carries one detachment's typed state or draft over to another. */
export default function Beyond12Form(props: FormProps) {
  return <Beyond12FormInner key={`${props.mode}:${props.detachmentId}:${props.initial?.id ?? ''}`} {...props} />
}

function Beyond12FormInner({
  mode, detachmentId, detachmentName, userId, rosterGuards, defaultReportedBy, initial, todayPht, nowMs,
}: FormProps) {
  const router = useRouter()
  const formRef = useRef<HTMLFormElement>(null)
  const startSubmitTelemetry = useSubmitTelemetry(FORM_ID)
  const isNew = mode === 'new'
  // A shell saved offline: the day the phone says it is (flagged) replaces the baked-in server day until the date is touched.
  const fresh = useShellFreshToday({ serverToday: todayPht, serverNowMs: isNew ? (nowMs ?? null) : null })
  const defaults = useMemo(() => initialState({ initial, todayPht: fresh.today, defaultReportedBy }), [initial, fresh.today, defaultReportedBy])
  const [s, setS] = useState<State>(defaults)
  // Set once the date is the supervisor's (typed, or restored with a draft): the default no longer follows the clock.
  const [dateLocked, setDateLockedState] = useState(false)
  // The ref is what the effect below reads: a restore and a correction can land in the same commit, before the state is seen.
  const dateLockedRef = useRef(false)
  const setDateLocked = (locked: boolean) => { dateLockedRef.current = locked; setDateLockedState(locked) }
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState(false)
  const [result, setResult] = useState<Beyond12ActionState | null>(null)
  const [missing, setMissing] = useState<string[]>([])
  const [checkOnly, setCheckOnly] = useState<string[]>([])

  const { restored, restoredAt, clear, flush } = useControlledDraft(toSnapshot(s, defaults), {
    storageKey: draftKey(FORM_ID, userId, `det:${detachmentId}`),
    // Off once saved on this phone: a waiting autosave would change the draft after it was copied onto the queued report (#776).
    enabled: isNew && !queued,
  })
  const finalLast = useRef<Beyond12Stage>('initial')
  const appliedRestore = useRef(false)
  useEffect(() => {
    if (!restored || appliedRestore.current) return
    appliedRestore.current = true
    setDateLocked(true)
    setS((prev) => fromSnapshot(restored as Record<string, unknown>, prev))
  }, [restored])

  useEffect(() => {
    if (!isNew || dateLockedRef.current) return
    setS((prev) => (prev.incidentDate === fresh.today ? prev : applySuggestions({ ...prev, incidentDate: fresh.today })))
  }, [isNew, fresh.today])

  const update = (patch: Partial<State>) => setS((prev) => applySuggestions({ ...prev, ...patch }))
  // A new guard answers a "pick a different guard" / "needed" flag on the guard field: drop it now, not only at the next save.
  const pickGuard = (guardId: string) => {
    update({ guardId })
    setMissing((m) => m.filter((f) => f !== 'guard_id'))
    setCheckOnly((c) => c.filter((f) => f !== 'guard_id'))
  }
  const setClock = (key: ClockName, patch: Partial<Clock>) =>
    setS((prev) => applySuggestions({ ...prev, times: { ...prev.times, [key]: { ...prev.times[key], ...patch } } }))
  const clockProps = (key: ClockName, label: string) => ({
    name: key, label, date: s.times[key].date, time: s.times[key].time,
    onDateChange: (date: string) => setClock(key, { date, dateEdited: true }),
    onTimeChange: (time: string) => setClock(key, { time, timeEdited: true }),
    invalid: isFlagged(`${key}_at`), note: noteFor(`${key}_at`),
  })

  const beyond = s.reportType === 'beyond_12_hours'
  const noRecall = beyond && s.noRecall
  const flagged = new Set([...missing, ...checkOnly].map(beyond12InputName))
  function isFlagged(field: string): boolean { return flagged.has(beyond12InputName(field)) }
  function noteFor(field: string): string {
    if (checkOnly.includes(field)) return 'These times do not fit together. Check it.'
    // A guard that IS selected is flagged when the server refuses that guard (moved away / no longer eligible): say what to do, not "needed".
    if (field === 'guard_id' && s.guardId) return 'Pick a different guard'
    return field === 'guard_id' || field === 'incident_date' ? 'Needed to save this report' : 'Needed for Final'
  }

  // Live durations, from the same instants the report is saved with.
  const extended = durationLabel(instant(s.times.regular_end), instant(s.times.time_out))
  const dutyHours = durationLabel(instant(s.times.recalled_time_in), instant(s.times.recalled_duty_end))
  const unmannedHours = durationLabel(instant(s.times.unmanned_from), instant(s.times.recalled_time_in))

  const rosterHasGuard = !s.guardId || rosterGuards.some((g) => g.id === s.guardId)
  const finalLocked = mode === 'edit' && initial?.stage === 'final'

  function buildQueueItem(fd: FormData): BuiltItem {
    // Write a waiting autosave before the draft is copied onto the queued report, so the copy holds what is sent (#776).
    flush()
    const entries: Array<[string, string]> = []
    for (const [k, v] of fd.entries()) if (typeof v === 'string') entries.push([k, v])
    return { formId: FORM_ID, userId, kind: 'formdata', payload: entries, doneUrls: [], pendingPhotos: [], label: 'Beyond 12 hours report' }
  }

  async function submit(stage: Beyond12Stage, allowDuplicate = false) {
    if (busy || !formRef.current) return
    setResult(null); setMissing([]); setCheckOnly([])
    const fd = new FormData(formRef.current)
    fd.set('detachment_id', detachmentId)
    // One id per attempt: the new report's client_submission_id, or the edit's op id. The offline queue re-sends it on every retry.
    const attemptId = crypto.randomUUID()
    fd.set('client_submission_id', attemptId)
    if (allowDuplicate) fd.set('allow_duplicate', '1')
    if (mode === 'edit' && initial) {
      fd.set('id', initial.id)
      fd.set('expected_updated_at', initial.updated_at)
      if (stage === 'final') fd.set('finalize', '1')
    } else {
      fd.set('stage', stage)
    }

    // Blocked here, not in a queue that would hold an unsendable report for days.
    const report = reportFromForm(fd, stage)
    let bad = stage === 'final' ? missingFinal(report) : problemsAtInitial(report)
    if (stage === 'final' && beyond) {
      // No: the recalled fields are hidden, so what is missing is the reason. Yes: they are required even though a reason is there.
      const answered = noRecall
        ? bad.map((f) => ((RECALL_FIELDS as readonly string[]).includes(f) ? 'reason' : f))
        : [...bad, ...RECALL_FIELDS.filter((f) => !report[f])]
      bad = [...new Set(answered)].sort()
    }
    if (bad.length > 0) {
      const odd = new Set(inconsistentFields(report))
      setMissing(bad.filter((f) => !odd.has(f))); setCheckOnly(bad.filter((f) => odd.has(f)))
      setResult({ error: `${stage === 'final' ? 'Some details needed for Final are missing' : 'Some details need fixing'}: ${bad.map(beyond12FieldLabel).join(', ')}.`, code: 'invalid', missing: bad })
      return
    }

    setBusy(true)
    const telemetry = startSubmitTelemetry()
    let failed = false
    try {
      const res = await submitWithOfflineFallback({
        formId: FORM_ID, userId, clientSubmissionId: attemptId, hasPendingUpload: false, hasUploadError: false,
        online: async () => {
          const r = await (mode === 'edit' ? updateBeyond12 : fileBeyond12)({}, fd)
          if (r?.error) {
            failed = true
            const odd = new Set(inconsistentFields(report))
            setResult(r)
            setMissing((r.missing ?? []).filter((f) => !odd.has(f))); setCheckOnly((r.missing ?? []).filter((f) => odd.has(f)))
          }
        },
        buildQueueItem: () => buildQueueItem(fd),
      })
      if (res.queued) { telemetry.set('queued'); setQueued(true); return }
      if (failed) telemetry.set('error')
    } catch (err) {
      if (isNextRedirect(err)) {
        router.push(redirectUrlFromDigest((err as { digest?: unknown }).digest) ?? BEYOND_12_LIST_PATH)
        return
      }
      telemetry.set('error')
      setResult({ error: offlineSaveErrorMessage(err) })
    } finally {
      setBusy(false)
      telemetry.flush()
    }
  }

  if (queued) {
    return (
      <div className="p-6 max-w-2xl">
        <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
          <p className="font-medium">✓ Saved on this phone.</p>
          <p className="mt-1">It&apos;ll send automatically when you&apos;re back online — you can close this page.</p>
        </div>
      </div>
    )
  }

  const err = (field: string) => (isFlagged(field) ? { 'aria-invalid': true as const, 'aria-describedby': `${field}_note` } : {})
  const fieldNote = (field: string) => (isFlagged(field) ? <p id={`${field}_note`} className="mt-1 text-xs text-red-600">{noteFor(field)}</p> : null)
  const guardOptions = (
    <select
      id="guard_id" name="guard_id" value={s.guardId} onChange={(e) => pickGuard(e.target.value)} className={`${inputCls} ${TAP_SELECT_ALWAYS}`} {...err('guard_id')}
    >
      <option value="">Select a guard…</option>
      {!rosterHasGuard && <option value={s.guardId}>{initial?.guard_name ?? 'Selected guard'}</option>}
      {rosterGuards.map((g) => <option key={g.id} value={g.id}>{g.guard_code ? `${g.full_name} (${g.guard_code})` : g.full_name}</option>)}
    </select>
  )

  return (
    <div className="p-6 max-w-2xl">
      <h1 className="text-xl font-bold text-gray-900 mb-1">Beyond 12 Hours / Unmanned Post</h1>
      <p className="text-sm text-gray-500 mb-6">{detachmentName}</p>

      {isNew && restoredAt !== null && (
        <RestoredDraftBanner savedAt={restoredAt} onDiscard={() => { clear(); setS(defaults); setDateLocked(false) }} />
      )}

      <form ref={formRef} onSubmit={(e) => e.preventDefault()} className="space-y-5">
        {result?.error && result.code !== 'duplicate' && (
          <div role="alert" className="rounded-md bg-red-50 border border-red-200 p-4 text-sm text-red-700">{result.error}</div>
        )}
        {result?.code === 'duplicate' && (
          <WarningBanner title="A report for this guard on this date already exists." description="Open it to check, or save this one anyway if it is a different incident.">
            <div className="mt-3 flex flex-wrap gap-3 text-sm">
              {result.duplicateId && (
                <Link href={`${BEYOND_12_LIST_PATH}/${result.duplicateId}`} className="font-medium text-blue-700 underline">Open it</Link>
              )}
              <button type="button" disabled={busy} onClick={() => submit(finalLast.current, true)} className="font-medium text-amber-900 underline">
                This is a different incident
              </button>
            </div>
          </WarningBanner>
        )}

        <fieldset>
          <legend className="block text-sm font-medium text-gray-700 mb-2">Report type</legend>
          <div className="flex flex-col gap-2">
            {([['beyond_12_hours', 'Beyond 12 Hours'], ['unmanned_post', 'Unmanned Post']] as const).map(([value, label]) => (
              <label key={value} className="flex items-center gap-2 text-sm text-gray-700">
                <input type="radio" name="report_type" value={value} checked={s.reportType === value} onChange={() => update({ reportType: value })} />
                {label}
              </label>
            ))}
          </div>
        </fieldset>

        <div>
          <label htmlFor="incident_date" className="block text-sm font-medium text-gray-700 mb-1">Date</label>
          <input id="incident_date" name="incident_date" type="date" value={s.incidentDate} onChange={(e) => { setDateLocked(true); update({ incidentDate: e.target.value }) }} className={inputCls} {...err('incident_date')} />
          {isNew && shellFreshNote(fresh) && !dateLocked && (
            <p id="incident_date_device_note" className="mt-1 text-xs text-amber-700">{shellFreshNote(fresh)}</p>
          )}
          {fieldNote('incident_date')}
        </div>

        <div>
          <label htmlFor="guard_id" className="block text-sm font-medium text-gray-700 mb-1">{beyond ? 'Extending guard' : 'Absent guard'}</label>
          {guardOptions}
          {fieldNote('guard_id')}
        </div>

        {beyond && (
          <fieldset>
            <legend className="block text-sm font-medium text-gray-700 mb-2">Shift</legend>
            <div className="flex gap-6">
              {([['day', 'Day shift'], ['night', 'Night shift']] as const).map(([value, label]) => (
                <label key={value} className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="radio" name="shift" value={value} checked={s.shift === value} onChange={() => update({ shift: value })} {...err('shift')} />
                  {label}
                </label>
              ))}
            </div>
            {fieldNote('shift')}
          </fieldset>
        )}

        <div>
          <label htmlFor="post_assigned" className="block text-sm font-medium text-gray-700 mb-1">Post assigned</label>
          <input id="post_assigned" name="post_assigned" type="text" value={s.post} onChange={(e) => update({ post: e.target.value })} className={inputCls} {...err('post_assigned')} />
          {fieldNote('post_assigned')}
        </div>

        {beyond && (
          <fieldset>
            <legend className="block text-sm font-medium text-foreground mb-2">Was a replacement guard called?</legend>
            <div className="flex flex-wrap gap-6">
              {([['yes', 'Yes, a guard was recalled'], ['no', 'No guard was recalled']] as const).map(([value, label]) => (
                <label key={value} className={`flex items-center gap-2 text-sm text-foreground ${TAP_ALWAYS}`}>
                  <input type="radio" name="guard_recalled" value={value} checked={s.noRecall === (value === 'no')}
                    onChange={() => { setMissing([]); setCheckOnly([]); update(value === 'no' ? { noRecall: true, stayReason: s.stayReason || s.reason } : { noRecall: false }) }} />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
        )}

        <div>
          <label htmlFor="reason" className="block text-sm font-medium text-gray-700 mb-1">{noRecall ? 'Why did the guard stay longer?' : 'Reason'}</label>
          <Textarea id="reason" name="reason" required={noRecall} value={noRecall ? s.stayReason : s.reason} onChange={(e) => update(noRecall ? { stayReason: e.target.value } : { reason: e.target.value })} {...err('reason')} />
          {fieldNote('reason')}
        </div>

        {beyond ? (
          <>
            <section className="space-y-4 rounded-lg border border-gray-200 p-4">
              <h2 className="text-sm font-semibold text-gray-900">Extending (outgoing) guard</h2>
              <ClockField {...clockProps('regular_end', 'End time of regular duty')} />
              <ClockField {...clockProps('time_out', 'Time out')} />
              {extended && <p className="text-sm text-gray-700">Time Extended: {extended}</p>}
            </section>
            <section className="space-y-4 rounded-lg border border-gray-200 p-4">
              {!noRecall && (
                <>
                  <h2 className="text-sm font-semibold text-gray-900">Recalled guard</h2>
                  <RecalledGuardSearch label="Recalled guard" detachmentId={detachmentId} value={s.recalled} onChange={(recalled) => update({ recalled })} invalid={isFlagged('recalled_guard_id')} note={noteFor('recalled_guard_id')} />
                  <ClockField {...clockProps('recalled_at', 'Time recalled by supervisor')} />
                  <ClockField {...clockProps('recalled_time_in', 'Time in')} />
                  <ClockField {...clockProps('recalled_duty_end', 'Duty end')} />
                  {dutyHours && <p className="text-sm text-gray-700">No. of Hours Duty: {dutyHours}</p>}
                </>
              )}
              <fieldset>
                <legend className="block text-sm font-medium text-gray-700 mb-2">Eligible for hazard pay</legend>
                <div className="flex gap-6">
                  {([['yes', 'Yes'], ['no', 'No']] as const).map(([value, label]) => (
                    <label key={value} className="flex items-center gap-2 text-sm text-gray-700">
                      <input type="radio" name="hazard_pay" value={value} checked={s.hazard === value} onChange={() => update({ hazard: value })} {...err('hazard_pay')} />
                      {label}
                    </label>
                  ))}
                </div>
                {fieldNote('hazard_pay')}
              </fieldset>
            </section>
          </>
        ) : (
          <section className="space-y-4 rounded-lg border border-gray-200 p-4">
            <ClockField {...clockProps('unmanned_from', 'Unmanned from')} />
            <RecalledGuardSearch label="Covering guard (if any)" detachmentId={detachmentId} value={s.recalled} onChange={(recalled) => update({ recalled })} invalid={isFlagged('recalled_guard_id')} note={noteFor('recalled_guard_id')} />
            <ClockField {...clockProps('recalled_time_in', 'Covered at')} />
            {unmannedHours && <p className="text-sm text-gray-700">Hours Unmanned: {unmannedHours}</p>}
          </section>
        )}

        <div>
          <label htmlFor="reported_by_name" className="block text-sm font-medium text-gray-700 mb-1">Reported by</label>
          <input id="reported_by_name" name="reported_by_name" type="text" value={s.reportedBy} onChange={(e) => update({ reportedBy: e.target.value })} className={inputCls} />
        </div>

        <div className="flex flex-wrap gap-3 pt-4 border-t border-gray-100">
          {!finalLocked && (
            <button type="button" disabled={busy} onClick={() => { finalLast.current = 'initial'; void submit('initial') }}
              className="flex-1 rounded-md border border-blue-600 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50">
              {busy ? 'Saving…' : 'Save as Initial'}
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => { finalLast.current = 'final'; void submit('final') }}
            className="flex-1 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50">
            {busy ? 'Saving…' : 'Save as Final'}
          </button>
          <Link href={BEYOND_12_LIST_PATH} className="px-4 py-2 text-sm text-gray-600 hover:text-gray-900">Cancel</Link>
        </div>
      </form>
    </div>
  )
}
