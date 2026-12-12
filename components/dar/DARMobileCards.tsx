'use client'
// components/dar/DARMobileCards.tsx
//
// Mobile-first DAR encoding layout. One card per (post, shift), tap-to-expand
// for editing. Save fires per-card on field blur or after a 3s debounce.
// Optimistic-lock conflict is handled by saveDarEntry returning conflict: true
// plus the row as the server currently holds it. The card re-arms its lock
// from that snapshot (the recovery loop in fireSave) so a conflict can never wedge
// the card permanently, and only replays the edit when nobody made a real
// change; a genuine clash is surfaced with both values and left to the user.
//
// Cards are grouped by per-post shift coverage so the field DC can scan the
// roster at a glance:
//   - "Both shifts (DS + NS)" — posts that need a guard on every shift
//   - "Day shift only" — DS-only posts (DC, Roving, single-shift roles)
//   - "Night shift only" — NS-only posts (ADC, night-only roles)

import { useState, useTransition, useRef, useCallback, useEffect, useMemo, type ReactNode } from 'react'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { saveDarEntry } from '@/lib/dar/save-entry'
// The result types live in their own module, not behind the 'use server'
// boundary: `export type { X }` inside a 'use server' file is not erased by
// Next's SWC transform and ships a ReferenceError in the build log (#1010).
import type { SaveDarEntryResult, DarEntrySnapshot } from '@/lib/dar/save-entry-result'
import { sameFields, type FieldSnapshot } from '@/lib/dar/entry-snapshot'
import type { RosterRow } from '@/lib/dar/build-roster'
import { DAR_STATUS_CODES, isPresentCode } from '@/lib/dar/status-codes'
import { normalizeShiftTimesForSave, endsBeforeStart } from '@/lib/dar/pht-time'
import { isoToPhtLocal, phtLocalToIso } from '@/lib/datetime/pht'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { EMPLOYEE_ASSIGNABLE_STATUSES, EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_OUT_STATUSES } from '@/lib/employee-statuses'
import { AreaGroups } from '@/components/dar/AreaGroups'
import { submitDarForDate } from '@/lib/dar/submit-actions'
import { toast } from 'sonner'
import { heldToastText, type HeldGuard } from '@/lib/dar/closed-hold-text'
import { HeldForOfficeNotice } from '@/components/dar/HeldForOfficeNotice'
import type { DarRowInput } from '@/lib/dar/submit-core'
import { DarSubmitBar } from '@/components/dar/DarSubmitBar'
import { minutesToDeadline, type DarDutyWindows } from '@/lib/dar/deadline'
import { hintDiffers, hintLabel, hintPatch, type DarSoundoffHint } from '@/lib/dar/soundoff-hint'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useFilingReview, type FilingOutcome } from '@/components/reports/ai-grammar/useFilingReview'
import { grammarParam, type FilingGrammar } from '@/lib/ai-grammar/filing-normalise'
import { unmannedSegments, handoverSegments, applyUnmannedFinal, type Shift } from '@/lib/dar/filing-segments'
import { backwardsTimesMessage } from '@/lib/dar/precheck'
import { useSupervisorDarScope } from '@/components/dar/supervisor-dar-scope'
import { fetchFilingKinds } from '@/components/reports/ai-grammar/filing-fetch'
import { isOnline } from '@/lib/offline/use-online-status'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

type Guard = { id: string; full_name: string; guard_code: string | null }

type Props = {
  detachmentId: string
  workDate: string
  roster: RosterRow[]
  // Guards already on the loaded roster — used to render initial card labels.
  guards: Guard[]
  // All guards currently assigned to this detachment. Default picker scope so
  // the DC sees their own roster first.
  detachmentGuards: Guard[]
  // The signed-in supervisor's employee id (null for admins) — used to
  // default-collapse areas they don't lead so they land on their own area
  // first.
  leadEmployeeId: string | null
  // The detachment's dar_submit_deadline_minutes, counted from the END OF THE
  // LAST SHIFT covering the work date (§5.10) — not from its midnight, which is
  // what made every DAR late. null / 0 means the site has no deadline and a
  // submit is never "late".
  deadlineMinutes: number | null
  // The site's duty windows, which supply that anchor.
  dutyWindows: DarDutyWindows | null
  // max(signed_at) across the loaded dar_entries for this (det, date), or null
  // when the DAR has never been submitted. Seeds the bar's "Submitted ✓" state.
  initialSubmittedAt: string | null
  // Payroll period for this date is closed — the server would refuse the
  // submit, so disable it with the same wording rather than let the tap fail.
  periodClosed: boolean
  // The payroll-period lookup failed: render read-only like a closed period, but say "couldn't check", not "closed".
  periodLockUnknown?: boolean
  // Existing dar_entries.notes keyed `${post_id}-${shift}`. The portal has no
  // notes field, but the submit upserts the whole row — echoing the stored
  // value back keeps an admin-entered note from being wiped by a submit.
  initialNotes: Record<string, string | null>
  // Server-computed Date.now() from the page (same prop DeadlineCountdownBanner
  // gets) — seeds the "late" clock so the first client render matches the
  // server HTML; reading Date.now() during render here would fail hydration.
  nowMs: number
  // The guards' sound-off sessions for this (detachment, date), keyed by guard
  // id — the source of the "Use sound-off times" button. Absent / empty hides it.
  soundoffByGuard?: Record<string, DarSoundoffHint>
  // Arrive from the DMC's DAR grid (`?guard=`): expand and scroll to this
  // guard's card, ringed for a few seconds.
  focusGuardId?: string | null
  // Guards the office is holding on this report (closed payroll at another site), for the badge after a reload (#2968). A failed lookup passes nothing.
  heldGuards?: HeldGuard[]
  // This site's name, for the "not paid at …" toast; absent reads "this site".
  siteName?: string | null
}

// How long the arrival ring stays on the focused card.
const FOCUS_RING_MS = 4000

type CardState = {
  guardId: string | null
  // Displayed name + secondary line for the collapsed card. Initial value
  // comes from the loaded roster; EmployeePicker.onChange updates it when a
  // covering guard from another detachment is selected.
  guardLabel: string
  guardSubLabel: string
  statusCode: string
  timeIn: string | null
  timeOut: string | null
  // These times came off the post's duty window, not off anybody's watch.
  // The admin matrix has always greyed such a cell; the card — the surface
  // supervisors actually use — never showed it, so a schedule became payroll
  // invisibly (§5.9). Cleared the moment either field is edited.
  timePrefilled: boolean
  unmannedReason: string | null
  // Server-returned updated_at — drives the optimistic lock.
  clientUpdatedAt: string | null
  // The row's field values as the server last showed them to us (initial
  // load, last successful save, or a conflict re-read). A conflict whose
  // fields still match this is a moved timestamp, not a real edit — see
  // fireSave. Never used as a save payload; only as the comparison basis.
  serverBaseline: FieldSnapshot
  // The other writer's values, set only when a conflict was a REAL change we
  // refused to overwrite. Drives the conflict banner's "they have …" line.
  remote: FieldSnapshot | null
  saving: boolean
  lastSavedAt: number | null
  error: string | null
  conflict: boolean
  dirty: boolean
  expanded: boolean
  // True when the loaded row was already submitted/amended — used to surface
  // an "amendment" badge so the supervisor knows their edit is rewriting a
  // signed record (audit captures the prior values).
  wasSubmitted: boolean
  // The status selector is hidden by default — most rows are "present" and
  // the field is noise. Toggled open when the guard didn't report (VL, EL,
  // SL, etc.) or via the explicit override link.
  statusOverride: boolean
  // Guard picker scope. Default: scoped to detachmentGuards (the roster).
  // When the DC needs a covering guard from ANOTHER detachment, they click
  // "Guard is not part of roster" which flips this and shows EmployeePicker.
  lookupAnyGuard: boolean
  // Inside the "search any guard" picker: also offer guards who are NOT assignable now (resigned,
  // dismissed, AWOL, on leave, suspended …) so a day they already worked can still be paid.
  includeInactiveGuards: boolean
}

// Stable objects: EmployeePicker re-runs its search whenever `searchOpts` changes identity.
// Default = assignable only (the roster-style list). With the toggle on: assignable + currently out +
// separated. The picker shows each result's status pill, so the label tells the supervisor why they
// are listed. Same people-scope as before (any guard, no site filter) — only the status set widens.
const SEARCH_ASSIGNABLE = { statusIn: EMPLOYEE_ASSIGNABLE_STATUSES } as const
const SEARCH_INCLUDING_INACTIVE = {
  statusIn: [...EMPLOYEE_ASSIGNABLE_STATUSES, ...EMPLOYEE_OUT_STATUSES, ...EMPLOYEE_INACTIVE_STATUSES],
} as const

const DEBOUNCE_MS = 3000

// Consecutive automatic replays after an optimistic-lock conflict, per save.
// A replay only ever happens when the row's CONTENT was unchanged, so this is
// a backstop against two tabs of the same person trading writes, not a way to
// push an edit past somebody else's. Two is enough to settle that race; past
// that we stop and show the banner rather than keep hitting the server.
const MAX_CONFLICT_RETRIES = 2

function snapshotOf(s: Pick<CardState, 'guardId' | 'statusCode' | 'timeIn' | 'timeOut' | 'unmannedReason'>): FieldSnapshot {
  return {
    guardId: s.guardId,
    statusCode: s.statusCode,
    timeIn: s.timeIn,
    timeOut: s.timeOut,
    unmannedReason: s.unmannedReason,
  }
}

// DarEntrySnapshot is a FieldSnapshot plus the lock; drop the lock so the
// server's view of the row can be compared with ours.
function remoteToSnapshot({ updatedAt: _updatedAt, ...fields }: DarEntrySnapshot): FieldSnapshot {
  return fields
}

function makeInitialState(row: RosterRow, guards: Guard[], workDate: string): CardState {
  const guard = row.guard_id ? guards.find((g) => g.id === row.guard_id) : null
  // `buildRoster` hands back a bare 'HH:MM' when the cell is still showing the
  // post's scheduled window (`detachments.duty_*` are `time` columns). Anchor
  // it to the work date up front so card state holds exactly one shape — a real
  // instant or null. A bare time is not a valid `datetime-local` value, so
  // without this the field rendered EMPTY at every site with duty windows set
  // while React state still held the string, and the submit posted 'HH:MM'
  // straight into a timestamptz. The pair is anchored together so a night-shift
  // window (19:00 → 07:00) shows its end on the FOLLOWING day, which is both
  // what the DC means and what keeps hours_worked positive.
  const { timeIn, timeOut } = normalizeShiftTimesForSave(row.time_in, row.time_out, workDate)
  return {
    guardId: row.guard_id,
    guardLabel: guard?.full_name ?? '',
    guardSubLabel: guard?.guard_code ?? '',
    statusCode: row.status_code,
    timeIn,
    timeOut,
    timePrefilled: row.time_prefilled,
    unmannedReason: row.unmanned_reason ?? null,
    clientUpdatedAt: null, // populated on first save's response
    // The loaded row IS the server's current state, so it is our first
    // baseline: a conflict that still matches it changed nothing. (`sameFields`
    // compares times as instants, so the anchored pre-fill above still matches
    // the same moment spelled Postgres' way on a conflict re-read.)
    serverBaseline: {
      guardId: row.guard_id,
      statusCode: row.status_code,
      timeIn,
      timeOut,
      unmannedReason: row.unmanned_reason ?? null,
    },
    remote: null,
    saving: false,
    lastSavedAt: null,
    error: null,
    conflict: false,
    dirty: false,
    expanded: false,
    wasSubmitted: row.draft_or_submitted === 'submitted' || row.draft_or_submitted === 'amended',
    // Open the status override automatically when the loaded status isn't
    // the default "present" — that tells the DC there's something to review.
    statusOverride: row.status_code !== 'present',
    lookupAnyGuard: false,
    includeInactiveGuards: false,
  }
}

export function DARMobileCards({
  detachmentId, workDate, roster, guards, detachmentGuards, leadEmployeeId,
  deadlineMinutes, dutyWindows, initialSubmittedAt, periodClosed, periodLockUnknown, initialNotes,
  nowMs, soundoffByGuard, focusGuardId = null, heldGuards, siteName = null,
}: Props) {
  // Union of the loaded roster guards + detachment guards for label resolution.
  const allKnownGuards = useMemo(() => {
    const seen = new Map<string, Guard>()
    for (const g of detachmentGuards) seen.set(g.id, g)
    for (const g of guards) if (!seen.has(g.id)) seen.set(g.id, g)
    return Array.from(seen.values())
  }, [guards, detachmentGuards])

  const [states, setStates] = useState<CardState[]>(() => roster.map((r) => makeInitialState(r, allKnownGuards, workDate)))
  // The same card states, readable SYNCHRONOUSLY.
  //
  // Every deferred writer here — the debounce timer, a blur that React batched
  // with the change that preceded it, the submit — used to read `states` from
  // the closure it was created in, which is the state as of the render BEFORE
  // the edit that armed it. That is the §6.1 defect: `patch` called
  // `scheduleSave` in the same tick as `setStates`, so the timer held a
  // `fireSave` that still saw `dirty: false` and returned early. The first
  // edit wrote nothing; the second edit's timer carried the FIRST edit's
  // values and wrote those, then marked the card saved — a stale value in
  // payroll (post-signature amendments go straight through to dtr_entries)
  // with the card reading "Saved Ns ago".
  //
  // So state moves through `applyStates` and is read back from this ref. Never
  // call `setStates` directly — the ref would drift and the bug returns in a
  // shape that no longer looks like a closure.
  const statesRef = useRef<CardState[]>(states)
  const applyStates = useCallback((updater: (prev: CardState[]) => CardState[]) => {
    const next = updater(statesRef.current)
    statesRef.current = next
    setStates(next)
  }, [])
  // Debounce timers per card.
  const timersRef = useRef<Array<NodeJS.Timeout | null>>(roster.map(() => null))
  // Breaks the fireSave ⇄ scheduleSave cycle without putting either of them in
  // the other's dependency array — which is what would re-introduce a
  // per-render identity and, with it, a stale timer.
  const fireSaveRef = useRef<(idx: number) => void>(() => {})
  const scheduleSaveRef = useRef<(idx: number) => void>(() => {})

  const [_, startTransition] = useTransition()
  // Filing-time AI grammar review (3b). The step runs from the Submit button; the sibling handover panel is reached
  // through the scope (the page renders both inside one SupervisorDarScope).
  const filing = useFilingReview({ kind: 'dar', surface: 'dar-supervisor' })
  const scope = useSupervisorDarScope()
  const [filingNote, setFilingNote] = useState<string | null>(null)
  // F1/R3: while a submit is running the cards are frozen. `subGenRef` is the submission generation: a save that began in an
  // older generation may finish, but it may never re-arm a timer, retry, or surface a conflict (the submit reports for the card).
  const frozenRef = useRef(false)
  const subGenRef = useRef(0)
  // The newest generation a SUCCESSFUL submit has committed. A save from an older generation is "stale" (its outcome is the submit's to
  // report) only once that has happened; after Back or a failed submit nothing was committed, so an in-flight pre-freeze save
  // reports its own failure/conflict normally.
  const committedGenRef = useRef(0)
  const [frozen, setFrozen] = useState(false)
  // F4: the "changed since loaded" baseline for unmanned reasons. Seeded from rows ALREADY submitted at page load; advanced only
  // after a successful submit, from the submitted rows. Autosave (which moves the card's own serverBaseline) never touches it.
  const filingBaselineRef = useRef<Map<string, string | null> | null>(null)
  if (filingBaselineRef.current === null) {
    filingBaselineRef.current = new Map(
      roster.filter((r) => r.draft_or_submitted !== 'draft').map((r) => [`${r.post_id}:${r.shift}`, r.guard_id == null ? (r.unmanned_reason ?? null) : null] as const),
    )
  }
  // For "Both shifts" posts we render one card with two stacked shift forms.
  // Track expansion at the post level so a single tap toggles both shifts.
  const [expandedPosts, setExpandedPosts] = useState<Set<string>>(new Set())
  const togglePost = (postId: string) =>
    setExpandedPosts((prev) => {
      const next = new Set(prev)
      if (next.has(postId)) next.delete(postId)
      else next.add(postId)
      return next
    })

  const guardLabel = (id: string | null) =>
    !id ? '' : allKnownGuards.find((g) => g.id === id)?.full_name ?? `Guard ${id.slice(0, 8)}`

  // One-line rendering of the row as the server currently holds it, for the
  // conflict banner. Names the guard and the status only — the two fields a
  // supervisor needs in order to judge whose version is the right one.
  const describeSnapshot = (f: FieldSnapshot) => {
    const who = f.guardId
      ? guardLabel(f.guardId)
      : f.unmannedReason
        ? `unmanned (${f.unmannedReason})`
        : 'unmanned'
    const status = DAR_STATUS_CODES.find((c) => c.code === f.statusCode)?.label ?? f.statusCode
    return `${who} · ${status}`
  }

  // One toast per held guard-day per page load: an autosave of the same line must not repeat it every few seconds.
  const heldToldRef = useRef<Set<string>>(new Set())

  const fireSave = useCallback((idx: number) => {
    if (frozenRef.current) return
    const row = roster[idx]
    if (!row) return
    const s = statesRef.current[idx]
    if (!s || !s.dirty) return
    applyStates((prev) =>
      prev.map((c, i) => (i === idx ? { ...c, saving: true, error: null, conflict: false, remote: null } : c)),
    )
    const mine = snapshotOf(s)
    const gen = subGenRef.current
    startTransition(async () => {
      const send = (clientUpdatedAt: string | null) =>
        saveDarEntry({
          detachmentId,
          workDate,
          postId: row.post_id,
          shift: row.shift,
          guardId: s.guardId,
          statusCode: s.statusCode,
          timeIn: s.timeIn,
          timeOut: s.timeOut,
          unmannedReason: s.unmannedReason,
          clientUpdatedAt,
        })

      // The lock we are holding, and the server state we believe it matches.
      // Both advance as we recover, and whatever they end on is what we store
      // — so even a conflict we refuse to resolve leaves the card armed with a
      // CURRENT timestamp. That is the whole point: before this, a conflict
      // left clientUpdatedAt pinned to a value the row had already moved past,
      // so every later save from the card conflicted too and it could not be
      // saved again short of a full page reload.
      let lock = s.clientUpdatedAt
      let baseline = s.serverBaseline
      let blockedBy: FieldSnapshot | null = null
      let res: SaveDarEntryResult = await send(lock)

      // Optimistic-lock recovery, capped. A conflict means the row moved past
      // our timestamp; the server hands back the row as it stands now, so we
      // can always re-arm. We only REPLAY the edit when the row's content
      // still equals the baseline — i.e. the timestamp moved but nothing was
      // actually changed (the same person's second tab, or a no-op rewrite).
      // When the content genuinely differs we stop: replaying would silently
      // destroy the other supervisor's edit, which is exactly what the
      // optimistic lock exists to prevent.
      for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
        if (frozenRef.current || gen < committedGenRef.current) break      // R3: no optimistic retry once a submission has begun
        if (res.ok || !res.conflict || !res.current) break
        const remote = remoteToSnapshot(res.current)
        lock = res.current.updatedAt
        if (!sameFields(remote, baseline)) {
          blockedBy = remote
          break
        }
        baseline = remote
        res = await send(lock)
      }
      // R3: a conflict/error that surfaces AFTER the cards were frozen is not this card's to report — the submit owns the outcome.
      if (!res.ok && (frozenRef.current || gen < committedGenRef.current)) {
        applyStates((prev) => prev.map((c, i) => (i === idx ? { ...c, saving: false } : c)))
        return
      }
      // Cap exhausted while still conflicting: re-arm from the last snapshot
      // the server gave us and hand it to the user rather than looping.
      if (!res.ok && res.conflict && res.current && !blockedBy) {
        lock = res.current.updatedAt
        blockedBy = remoteToSnapshot(res.current)
      }

      // Did the card move on while this write was open? Measured BEFORE the
      // state update, against the values we actually sent. Only a SUCCESSFUL
      // save re-arms: a card left dirty by an error or a conflict must sit
      // there for the user to act on — re-arming it would turn a rejected
      // write (rate limit, closed period) into a 3-second retry loop.
      if (res.ok) {
        for (const h of res.held ?? []) {
          if (heldToldRef.current.has(h.guardId)) continue
          heldToldRef.current.add(h.guardId)
          toast.warning(heldToastText(h, { workDate, siteName }))
        }
      }
      const supersededByNewerEdit =
        res.ok && !sameFields(snapshotOf(statesRef.current[idx]), mine)

      applyStates((prev) =>
        prev.map((c, i) => {
          if (i !== idx) return c
          if (res.ok) {
            return {
              ...c,
              saving: false,
              // The card is only clean if it still holds what we just sent. An
              // edit typed while this save was in flight must NOT be cleared by
              // its completion — that is the same lost write as §6.1, just
              // arriving from the other side, and it ends the same way: the
              // card says "Saved" and the server holds the older value.
              dirty: !sameFields(snapshotOf(c), mine),
              error: null,
              conflict: false,
              remote: null,
              clientUpdatedAt: res.updatedAt,
              // What we just wrote is now what the server holds.
              serverBaseline: mine,
              lastSavedAt: Date.now(),
            }
          }
          return {
            ...c,
            saving: false,
            error: res.error,
            conflict: !!res.conflict,
            remote: blockedBy,
            // Re-arm even on a surfaced conflict, and adopt the other
            // writer's values as the new baseline — so "Save mine anyway" is
            // a single clean write against a current lock, not another
            // conflict, and it is the user who chose to overwrite.
            clientUpdatedAt: lock ?? c.clientUpdatedAt,
            serverBaseline: blockedBy ?? c.serverBaseline,
          }
        }),
      )
      // The user edited mid-flight: re-arm the debounce, because nothing else
      // will — `patch`'s own timer is the one that produced this save. Never across a
      // submission boundary (R3): the submit already holds this card's newest values.
      if (supersededByNewerEdit && !frozenRef.current && gen >= committedGenRef.current) scheduleSaveRef.current(idx)
    })
  }, [roster, detachmentId, workDate, siteName, applyStates])

  const scheduleSave = useCallback((idx: number) => {
    if (frozenRef.current) return
    if (timersRef.current[idx]) clearTimeout(timersRef.current[idx]!)
    timersRef.current[idx] = setTimeout(() => fireSaveRef.current(idx), DEBOUNCE_MS)
  }, [])

  useEffect(() => { fireSaveRef.current = fireSave }, [fireSave])
  useEffect(() => { scheduleSaveRef.current = scheduleSave }, [scheduleSave])

  const patch = (idx: number, p: Partial<CardState>) => {
    if (frozenRef.current) return
    applyStates((prev) => prev.map((c, i) => (i === idx ? { ...c, ...p, dirty: true } : c)))
    scheduleSave(idx)
  }

  const onBlurFireSave = (idx: number) => {
    if (frozenRef.current) return
    if (timersRef.current[idx]) {
      clearTimeout(timersRef.current[idx]!)
      timersRef.current[idx] = null
    }
    fireSave(idx)
  }

  // Stable global index map — `${post_id}-${shift}` → index into the full
  // `roster` array. `states` and `timersRef` are sized to and indexed by
  // position in the FULL roster, so any subset (e.g. one area's rows) must
  // resolve back to these global indices rather than re-deriving its own
  // local index — otherwise card saves would misroute to the wrong row.
  const globalIdx = useMemo(
    () => new Map(roster.map((r, i) => [`${r.post_id}-${r.shift}`, i] as const)),
    [roster],
  )

  // ── ?guard= focus ─────────────────────────────────────────────────────────
  // Index of the card ringed on arrival, cleared after FOCUS_RING_MS. Mount-only
  // on purpose: the URL param is read once; a later roster edit must not yank
  // the page back to that card. No clock is read here — the timers fire after
  // mount, never during render.
  const [focusIdx, setFocusIdx] = useState<number | null>(null)
  useEffect(() => {
    if (!focusGuardId) return
    const idx = roster.findIndex((r) => r.guard_id === focusGuardId)
    if (idx < 0) return
    const row = roster[idx]
    // A single-shift card opens through its own state, a both-shifts card
    // through the post-level set; setting both is harmless and keeps this
    // independent of how computeGroups ends up grouping the post.
    applyStates((prev) => prev.map((c, i) => (i === idx ? { ...c, expanded: true } : c)))
    setExpandedPosts((prev) => new Set(prev).add(row.post_id))
    setFocusIdx(idx)
    const raf = requestAnimationFrame(() => {
      // A both-shifts card carries the DS id for the whole post.
      const el = document.getElementById(`dar-card-${row.post_id}-${row.shift}`)
        ?? document.getElementById(`dar-card-${row.post_id}-DS`)
      el?.scrollIntoView?.({ block: 'center' })
    })
    const clear = setTimeout(() => setFocusIdx(null), FOCUS_RING_MS)
    return () => { cancelAnimationFrame(raf); clearTimeout(clear) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only: the ?guard= param is read once on arrival
  }, [])

  // ── Submit ────────────────────────────────────────────────────────────────
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()
  const [submittedAt, setSubmittedAt] = useState<string | null>(initialSubmittedAt)

  // Seeded from the server's Date.now() (nowMs) so the first client render
  // matches the server HTML, then ticked — a supervisor who sits on the page
  // across the deadline boundary still gets the late prompt on their next tap.
  // Never read Date.now()/new Date() directly in this render: a guard phone
  // with a skewed clock would disagree with the server HTML (#418).
  const [nowForDeadline, setNowForDeadline] = useState(() => new Date(nowMs))
  useEffect(() => {
    if (!deadlineMinutes || deadlineMinutes <= 0) return
    const id = setInterval(() => setNowForDeadline(new Date()), 30_000)
    return () => clearInterval(id)
  }, [deadlineMinutes])

  // Minutes past the site's PHT deadline. <= 0 (or no deadline configured)
  // means on time. The actual submit is still gated server-side; this label
  // only decides whether the late-reason prompt opens.
  const minutesLate =
    typeof deadlineMinutes === 'number' && deadlineMinutes > 0
      ? -minutesToDeadline(nowForDeadline, workDate, deadlineMinutes, dutyWindows)
      : 0

  const disabledReason =
    roster.length === 0
      ? 'No posts are active for this date — nothing to submit.'
      : periodLockUnknown
        ? "Couldn't check the payroll period — try again."
        : periodClosed
          ? 'Payroll period is closed for this date.'
          : null

  // The submit was cancelled (Back) or failed: the debounce timers were cancelled for the submit, so re-arm every dirty card.
  const rearmDirtyCards = useCallback(() => {
    statesRef.current.forEach((c, i) => { if (c.dirty && !c.saving && !timersRef.current[i]) scheduleSaveRef.current(i) })
  }, [])

  const runSubmit = useCallback(async (rows: DarRowInput[], lateReason: string | null) => {
    const handle = scope?.handoverRef.current ?? null
    const notes: string[] = []
    const unsettledNotes: string[] = []   // only worded when grammar was really available (not when the feature is Off / offline)
    const myGen = subGenRef.current
    // With nothing else to check (a fully manned DAR) begin() never reads the kinds, so "ran" is false even with grammar on.
    // Settle that AFTER the submit, from the cached kinds read (a fetch, never a Server Action, so it cannot get ahead of the
    // submit): the line is shown only when a check would have been available.
    const noteUnsettledLate = async () => {
      try {
        if (!isOnline() || !(await fetchFilingKinds()).has('dar')) return
        if (subGenRef.current === myGen) setFilingNote((cur) => [cur, ...unsettledNotes].filter(Boolean).join(' '))
      } catch { /* the line is a courtesy; never let it surface */ }
    }
    let owner = true            // false only for a duplicate tap that lost to an attempt already running
    let handedOff = false       // true once the submit transition owns the release
    const release = (rearm: boolean) => {
      frozenRef.current = false; setFrozen(false)
      scope?.setLocked(false)
      scope?.handoverRef.current?.resume()       // save text that is still unsaved right now (success, failure and Back alike)
      setSubmitting(false)
      if (rearm) rearmDirtyCards()
    }
    try {
      // 1. Handover: build the segment from text that is ALREADY persisted — a pure read, no action. Unsettled => not checked.
      const persisted: Partial<Record<Shift, boolean>> = {}
      const handoverValues: Partial<Record<Shift, string>> = {}
      let out: FilingOutcome
      try {
        let loaded: Partial<Record<Shift, string>> | null = null
        if (handle) {
          const snap = handle.readSaved()
          const onScreen = handle.read().values
          // A DAR that was never submitted counts as new: a draft-saved note is not "loaded text".
          loaded = submittedAt !== null ? snap.loaded : null
          for (const shift of ['DS', 'NS'] as const) {
            if (snap.unsettled[shift]) {
              if (onScreen[shift].trim().length >= 3) unsettledNotes.push(`The ${shift === 'DS' ? 'day' : 'night'} shift handover note was not checked — it has changes that are not saved yet.`)
            } else {
              handoverValues[shift] = snap.saved[shift]
              persisted[shift] = true
            }
          }
        }
        // 2. Segments + the step (fetch only; ONE 15 s deadline; auto-skips return proceed(null) immediately).
        const baselines = filingBaselineRef.current!
        const current = statesRef.current
        const segments = [
          ...unmannedSegments(roster.map((r, i) => ({
            postId: r.post_id, shift: r.shift, postCode: r.post_code, postName: r.post_name,
            guardId: current[i].guardId, unmannedReason: current[i].unmannedReason,
            baseline: baselines.has(`${r.post_id}:${r.shift}`) ? baselines.get(`${r.post_id}:${r.shift}`) : undefined,
          }))),
          ...handoverSegments(handoverValues, loaded),
        ]
        out = await filing.begin({ context: { detachmentId, date: workDate }, segments })
      } catch {
        out = { status: 'proceed', grammar: null, ran: false }   // the step never blocks a save
      }
      if (out.status === 'busy') { owner = false; return }                    // a duplicate tap: the first attempt owns everything
      if (out.status === 'cancelled') { handedOff = true; release(true); return }
      const grammar: FilingGrammar | null = out.grammar
      const lateNote = !out.ran && unsettledNotes.length > 0
      if (out.ran) notes.push(...unsettledNotes)
      // 3. The submit is the FIRST Server Action dispatched after begin. Accepted handover suggestions ride inside it.
      const handoverWrites = (grammar?.changes ?? [])
        // A retry re-sends the writer's decision for text a failed submit already applied (provenance), but must not write it
        // again: skip the write only while what is PERSISTED now already equals the decision's final text. If the writer reverted
        // (and the revert autosaved), the write goes out again so the stored note and the recorded decision agree.
        .filter((c) => c.field === 'handover_notes' && handoverValues[c.rowKey as Shift] !== c.final)
        .map((c) => ({ shift: c.rowKey as Shift, notes: c.final, expectedNotes: c.original }))
      const submitRows = grammar ? applyUnmannedFinal(rows, grammar.changes) : rows
      handedOff = true
      startTransition(async () => {
        let ok = false
        try {
          const input = { detachmentId, workDate, rows: submitRows, lateReason, ...(handoverWrites.length > 0 ? { handoverWrites } : {}) }
          const res = grammar ? await submitDarForDate(input, grammarParam(grammar)) : await submitDarForDate(input)
          // What the in-submit handover writes did (reported on success; on a refused submit they were never attempted): re-seed the panel, tell the writer.
          for (const w of handoverWrites) {
            const result = res.handoverResults?.[w.shift]
            // A refused submit returns no result for a write: the server only writes the note AFTER the submit succeeded, so the
            // write was never attempted. Keep the writer's wording and say nothing more (the submit error is already shown).
            if (result === undefined && !res.ok) continue
            const label = w.shift === 'DS' ? 'day' : 'night'
            if (result === 'applied') {
              if (handle && handle.read().values[w.shift].trim() === w.expectedNotes) handle.applyNotes(w.shift, w.notes)
              // The panel now holds the model's wording. If this submit fails, the retry must neither pay to re-check it nor lose
              // the writer's decision: carry the decision forward (its provenance row is only written by a SUCCESSFUL submit).
              filing.markApplied({ field: 'handover_notes', rowKey: w.shift, text: w.notes })
            } else {
              persisted[w.shift] = false
              notes.push(result === 'superseded'
                ? `The ${label} shift handover note changed since the check — your current wording was kept.`
                : `The ${label} shift handover note could not be updated — your current wording was kept.`)
            }
          }
          if (notes.length > 0) setFilingNote(notes.join(' '))
          // The server answered. submitDarForDate revalidates on ok; a returned error repaints nothing, so run a refresh an earlier rejected
          // call left owed (inside this transition: the lock holds until it is decided).
          const refreshOwed = noteServerReached()
          if (!res.ok) {
            setSubmitError(res.error)
            if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
            return
          }
          ok = true
          for (const h of res.held ?? []) { heldToldRef.current.add(h.guardId); toast.warning(heldToastText(h, { workDate, siteName })) }
          committedGenRef.current = subGenRef.current   // saves that began before this submit are now the submit's to report for
          // F1: everything below derives from the SUBMITTED rows, never from live card state.
          // Refresh every card's optimistic lock from the rows the server wrote, so a post-submit edit does not
          // immediately hit a 40001 conflict.
          const byKey = new Map(res.rows.map((w) => [`${w.post_id}-${w.shift}`, w.updated_at]))
          const submittedByKey = new Map(submitRows.map((r) => [`${r.post_id}-${r.shift}`, r]))
          applyStates((prev) => prev.map((c, i) => {
            const key = `${roster[i].post_id}-${roster[i].shift}`
            const sub = submittedByKey.get(key)!
            const submitted = { guardId: sub.guard_id, statusCode: sub.status_code, timeIn: sub.time_in, timeOut: sub.time_out, unmannedReason: sub.unmanned_reason ?? null }
            return {
              ...c,
              unmannedReason: submitted.unmannedReason,
              clientUpdatedAt: byKey.get(key) ?? c.clientUpdatedAt,
              // The submit wrote these values, so they are the server state now — refresh the baseline alongside the
              // lock or a later conflict would be measured against a pre-submit row.
              serverBaseline: submitted,
              dirty: !sameFields(snapshotOf({ ...c, unmannedReason: submitted.unmannedReason }), submitted),
              remote: null, wasSubmitted: true, saving: false, error: null, conflict: false, lastSavedAt: Date.now(),
            }
          }))
          // F4: advance the filing baselines — only now, only with text that is known persisted.
          for (const r of submitRows) filingBaselineRef.current!.set(`${r.post_id}:${r.shift}`, r.guard_id == null ? (r.unmanned_reason ?? null) : null)
          handle?.markSubmitted(persisted)
          filing.reset()
          setSubmittedAt(res.submittedAt)
        } catch (e) {
          // A redirect from the action means navigation is already under way: stay quiet.
          if (isNextRedirect(e)) return
          addBreadcrumbLazy('action.rejected', 'dar:submit')
          // The call itself rejected (network drop, deploy, server crash). The submit may have landed with only the
          // response lost, so repaint once; never show the exception's own text.
          setSubmitError(actionFailureText(e, 'Submit failed — check your connection and try again. It may already be submitted.'))
          // Inside the open transition, so the cards stay locked until the refresh is decided (the typed values stay on screen).
          if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        } finally {
          release(!ok)
          if (lateNote) void noteUnsettledLate()
        }
      })
    } catch (e) {
      // An unexpected throw before the submit: never leave the page frozen or locked.
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'dar:submit')
      // The submit itself was never sent, but a handover note flushed on the way may have saved: repaint once.
      setSubmitError(actionFailureText(e, 'Submit failed — check your connection and try again.'))
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } finally {
      if (owner && !handedOff) release(true)
    }
  }, [scope, roster, detachmentId, workDate, siteName, submittedAt, filing, applyStates, rearmDirtyCards, safeRefresh])

  const submitAll = useCallback((lateReason: string | null) => {
    if (frozenRef.current) return   // a submit is already running: a duplicate tap must not bump the generation or suspend the panel again
    // Client pre-check FIRST: an unmanned card needs a reason. The server
    // enforces this too, but failing here lets us point at the offending card.
    //
    // Ordering matters. This runs BEFORE the debounce timers are cancelled so
    // a rejected submit leaves the page exactly as it found it — cancelling
    // first would silently drop a pending auto-save on some unrelated card the
    // supervisor was mid-edit on, and nothing would reschedule it unless they
    // happened to touch that field again.
    const current = statesRef.current
    const missing = roster
      .map((r, i) => ({ r, i }))
      .filter(({ i }) => current[i].guardId === null && !(current[i].unmannedReason ?? '').trim())
    if (missing.length > 0) {
      const first = missing[0]
      setSubmitError(
        `${missing.length} unmanned post${missing.length === 1 ? '' : 's'} still need${missing.length === 1 ? 's' : ''} a reason: ` +
        missing.map(({ r }) => `${r.post_code} ${r.shift}`).join(', '),
      )
      // Open the first offender so the supervisor lands on the field to fill.
      applyStates((prev) => prev.map((c, i) => (i === first.i ? { ...c, expanded: true } : c)))
      setExpandedPosts((prev) => new Set(prev).add(first.r.post_id))
      return
    }

    // A manned post whose status counts as present needs a time in, or
    // `upsert_dtr_from_dar` writes no payroll row for it at all and the DAR
    // still shows as submitted. The server enforces this against
    // `dar_status_codes` (the authority); this mirror only exists so the
    // supervisor lands on the card instead of reading a list of post names.
    // time_out is deliberately not required — a DAR filed mid-shift has none.
    const noTimeIn = roster
      .map((r, i) => ({ r, i }))
      .filter(({ i }) => current[i].guardId !== null && isPresentCode(current[i].statusCode) && !current[i].timeIn)
    if (noTimeIn.length > 0) {
      const first = noTimeIn[0]
      // Cap the list. A windows-free site fails this on EVERY post (33 of 33
      // at Ayala North Exchange), and 33 post codes in a banner is a wall of
      // text that reads as a crash rather than an instruction. The first
      // offender is opened below, which is the actionable half.
      const named = noTimeIn.map(({ r }) => `${r.post_code} ${r.shift}`)
      const shown = named.slice(0, 5).join(', ') + (named.length > 5 ? `, +${named.length - 5} more` : '')
      setSubmitError(
        `${noTimeIn.length} post${noTimeIn.length === 1 ? '' : 's'} marked present ${noTimeIn.length === 1 ? 'has' : 'have'} no time in: ` +
        shown + '. Enter a time in, or change the status.',
      )
      applyStates((prev) => prev.map((c, i) => (i === first.i ? { ...c, expanded: true } : c)))
      setExpandedPosts((prev) => new Set(prev).add(first.r.post_id))
      return
    }

    // F6 — a doomed save never reaches the paid step: mirror submit-core.ts's "time out at or before the time in" rule
    // (same normalisation: the card state already holds normalizeShiftTimesForSave output).
    const backwards = roster.map((r, i) => ({ r, i })).filter(({ i }) => endsBeforeStart(current[i].timeIn, current[i].timeOut))
    if (backwards.length > 0) {
      const first = backwards[0]
      setSubmitError(backwardsTimesMessage(backwards.map(({ r }) => `${r.post_name} (${r.shift})`)))
      applyStates((prev) => prev.map((c, i) => (i === first.i ? { ...c, expanded: true } : c)))
      setExpandedPosts((prev) => new Set(prev).add(first.r.post_id))
      return
    }

    // Now that the submit is actually going ahead, cancel every card's pending
    // debounce: an in-flight saveDarEntry that landed AFTER the submit would
    // rewrite the row through dar_save_entry_locked and flip the just-signed
    // record straight to 'amended'.
    timersRef.current.forEach((t, i) => {
      if (t) { clearTimeout(t); timersRef.current[i] = null }
    })

    const rows: DarRowInput[] = roster.map((r, i) => {
      const s = current[i]
      return {
        post_id: r.post_id,
        shift: r.shift,
        guard_id: s.guardId,
        status_code: s.statusCode,
        time_in: s.timeIn,
        time_out: s.timeOut,
        unmanned_reason: s.unmannedReason,
        // Neither photos nor notes are editable on this surface. Echo the
        // loaded values so the whole-row upsert cannot erase them.
        photo_urls: r.photo_urls ?? [],
        notes: initialNotes[`${r.post_id}-${r.shift}`] ?? null,
      }
    })

    // Freeze + lock in the SAME tick as the snapshot: nothing can change between "what is filed" and "what the screen shows".
    frozenRef.current = true
    subGenRef.current += 1
    setFrozen(true)
    scope?.setLocked(true)
    scope?.handoverRef.current?.suspend()      // an ARMED handover debounce must not fire ahead of the submit (cancelled, not dispatched)
    setSubmitting(true)
    setSubmitError(null)
    setFilingNote(null)
    void runSubmit(rows, lateReason)
  }, [roster, initialNotes, applyStates, runSubmit, scope])

  const submitBar = (
    <DarSubmitBar
      submittedAt={submittedAt}
      submitting={submitting}
      error={submitError}
      disabledReason={disabledReason}
      minutesLate={minutesLate}
      onSubmit={submitAll}
    />
  )

  // Group cards by per-post shift coverage. "Both shifts" posts collapse the
  // two (post, shift) rows into a single card with one header and stacked
  // DS + NS shift forms inside, so the field DC sees "P3 Main Lobby" once
  // with two guard pickers rather than two separate cards.
  type BothPost = {
    postId: string
    postCode: string
    postName: string
    dsIdx: number
    nsIdx: number
  }
  type SingleCard = { row: typeof roster[number]; idx: number }
  type Group =
    | { kind: 'both'; label: string; items: BothPost[] }
    | { kind: 'single'; label: string; items: SingleCard[] }

  // Pure helper — mirrors the original per-post shift-coverage grouping, but
  // resolves each card's index via `globalIdx` (a lookup into the FULL
  // roster) instead of a subset-local forEach index. This lets it be called
  // on either the whole roster (flat/no-area path) or a single area's row
  // subset (area-grouped path) while `states[idx]` / `renderShiftForm(idx)`
  // stay valid either way.
  const computeGroups = useCallback((rows: RosterRow[]): Group[] => {
    const byPost = new Map<string, { dsIdx?: number; nsIdx?: number; row: RosterRow }>()
    rows.forEach((row) => {
      const cur = byPost.get(row.post_id) ?? { row }
      const idx = globalIdx.get(`${row.post_id}-${row.shift}`)
      if (idx === undefined) return
      if (row.shift === 'DS') cur.dsIdx = idx
      else cur.nsIdx = idx
      cur.row = row
      byPost.set(row.post_id, cur)
    })
    const both: BothPost[] = []
    const dsOnly: SingleCard[] = []
    const nsOnly: SingleCard[] = []
    for (const [postId, entry] of byPost) {
      const { dsIdx, nsIdx, row } = entry
      if (dsIdx !== undefined && nsIdx !== undefined) {
        both.push({ postId, postCode: row.post_code, postName: row.post_name, dsIdx, nsIdx })
      } else if (dsIdx !== undefined) {
        dsOnly.push({ row: roster[dsIdx], idx: dsIdx })
      } else if (nsIdx !== undefined) {
        nsOnly.push({ row: roster[nsIdx], idx: nsIdx })
      }
    }
    const out: Group[] = []
    if (both.length) out.push({ kind: 'both', label: 'Both shifts (DS + NS)', items: both })
    if (dsOnly.length) out.push({ kind: 'single', label: 'Day shift only', items: dsOnly })
    if (nsOnly.length) out.push({ kind: 'single', label: 'Night shift only', items: nsOnly })
    return out
  }, [roster, globalIdx])

  if (roster.length === 0) {
    return (
      <div className="space-y-3">
        <div className="rounded-md border bg-zinc-50 p-6 text-center text-sm text-zinc-500">
          No posts active for this date.
        </div>
        {submitBar}
      </div>
    )
  }

  const renderShiftForm = (idx: number) => {
    const s = states[idx]
    return (
      <div className="space-y-2.5 text-sm">
        {s.wasSubmitted && s.dirty && (
          <div className="rounded bg-amber-50 border border-amber-200 text-amber-900 px-2 py-1.5 text-xs">
            <span className="font-medium">Amending a submitted entry.</span>{' '}
            Saving rewrites the signed record. The prior values are kept in the audit log.
          </div>
        )}
        <div className="space-y-1">
          <label className="text-xs text-zinc-600">Guard</label>
          {s.lookupAnyGuard ? (
            <>
              <EmployeePicker
                name={`guard-${idx}`}
                recentKey="dar-roster-guard"
                defaultValue={s.guardId ?? ''}
                defaultLabel={s.guardLabel}
                defaultSubLabel={s.guardSubLabel}
                placeholder="Search any guard by name or code…"
                searchOpts={s.includeInactiveGuards ? SEARCH_INCLUDING_INACTIVE : SEARCH_ASSIGNABLE}
                showTrainingBadge
                onChange={(emp) => {
                  patch(idx, {
                    guardId: emp?.id ?? null,
                    guardLabel: emp?.full_name ?? '',
                    guardSubLabel: emp?.guard_code ?? '',
                  })
                }}
              />
              <label className={cn(TAP_MD, 'flex items-center gap-2 text-[11px] text-zinc-600 mt-1')}>
                {/* tap-ok: the wrapping label is the 44px target; the box is just its indicator */}
                <input
                  type="checkbox"
                  checked={s.includeInactiveGuards}
                  // A view-only toggle: it must not dirty the card or schedule a save of unchanged data.
                  onChange={(e) => { const on = e.target.checked; applyStates((prev) => prev.map((c, i) => (i === idx ? { ...c, includeInactiveGuards: on } : c))) }}
                  className="shrink-0"
                />
                <span>
                  Show inactive guards (resigned, dismissed, AWOL, on leave) — for days they already worked
                </span>
              </label>
              <button
                type="button"
                onClick={() => patch(idx, { lookupAnyGuard: false })}
                className={cn(TAP_MD, 'text-[11px] text-blue-600 underline mt-1')}
              >
                ← Back to roster picker
              </button>
            </>
          ) : (
            <>
              <select
                value={s.guardId ?? ''}
                onChange={(e) => {
                  const id = e.target.value || null
                  const g = id ? allKnownGuards.find((x) => x.id === id) : null
                  patch(idx, {
                    guardId: id,
                    guardLabel: g?.full_name ?? '',
                    guardSubLabel: g?.guard_code ?? '',
                  })
                }}
                onBlur={() => onBlurFireSave(idx)}
                className={cn(TAP_SELECT_MD, 'w-full rounded border border-zinc-300 bg-white px-2 py-1.5')}
              >
                <option value="">— Unmanned —</option>
                {detachmentGuards.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.full_name}{g.guard_code ? ` · ${g.guard_code}` : ''}
                  </option>
                ))}
                {/* If a guard is selected but isn't in the detachment roster
                    (e.g. previously chosen covering guard from another det),
                    keep them in the list so the value stays valid. */}
                {s.guardId && !detachmentGuards.some((g) => g.id === s.guardId) && (
                  <option value={s.guardId}>
                    {s.guardLabel || '(other detachment)'}
                  </option>
                )}
              </select>
              <button
                type="button"
                onClick={() => patch(idx, { lookupAnyGuard: true })}
                className={cn(TAP_MD, 'text-[11px] text-blue-600 underline mt-1')}
              >
                Guard is not part of roster (search any guard)
              </button>
            </>
          )}
        </div>
        {/* Status hidden by default — most rows are "present". When a guard
            didn't report (VL, EL, SL, training, AWOL), the DC clicks
            "Other status" to reveal the picker. Auto-opens when loaded
            status isn't "present". */}
        {s.statusOverride ? (
          <div className="space-y-1">
            <div className="flex justify-between items-center">
              <label className="text-xs text-zinc-600">Status</label>
              <button
                type="button"
                onClick={() => patch(idx, { statusOverride: false, statusCode: 'present' })}
                className={cn(TAP_MD, 'text-[10px] text-zinc-500 underline')}
              >
                Reset to Present
              </button>
            </div>
            <select
              value={s.statusCode}
              onChange={(e) => patch(idx, { statusCode: e.target.value })}
              onBlur={() => onBlurFireSave(idx)}
              className={cn(TAP_SELECT_MD, 'w-full rounded border border-zinc-300 bg-white px-2 py-1.5')}
            >
              {DAR_STATUS_CODES.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => patch(idx, { statusOverride: true })}
            className={cn(TAP_MD, 'text-[11px] text-blue-600 underline')}
          >
            Guard didn't report? Other status (VL, EL, SL, training, …)
          </button>
        )}
        {(() => {
          // Offer the guard's own sound-off. It only fills the card; the normal
          // debounced save still decides whether it is allowed (amend rules,
          // duplicate guard), and a closed period offers nothing at all.
          const hint = s.guardId ? soundoffByGuard?.[s.guardId] : undefined
          if (!hint || periodClosed || !hintDiffers(hint, s)) return null
          return (
            <button
              type="button"
              onClick={() => patch(idx, hintPatch(hint, s))}
              className={`${TAP_MD} w-full rounded-lg border border-sky-300 bg-sky-50 px-3 py-2 text-sm font-medium text-sky-800 hover:bg-sky-100`}
            >
              Use sound-off times ({hintLabel(hint)})
            </button>
          )
        })()}
        {/* One field per row on a phone: side by side, each datetime-local is ~170px
            at 390 and clips its AM/PM. Two columns from `sm`. */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1 min-w-0">
            <label className="text-xs text-zinc-600">Time in</label>
            <input
              type="datetime-local"
              // `slice(0, 16)` showed the UTC digits of a stored instant, and
              // this is a CONTROLLED input, so the field jumped 8h the moment
              // the supervisor picked a time — editing minutes against a wrong
              // display then stores a genuinely wrong instant. `new Date(v)`
              // on the way back parses in the runtime zone. Both directions go
              // through the canonical PHT pair (invariant #5).
              value={isoToPhtLocal(s.timeIn)}
              onChange={(e) => patch(idx, { timeIn: phtLocalToIso(e.target.value), timePrefilled: false })}
              onBlur={() => onBlurFireSave(idx)}
              className={cn(
                TAP_MD, 'w-full rounded border bg-white px-2 py-1.5',
                s.timePrefilled
                  ? 'border-amber-300 text-zinc-400 italic'
                  : 'border-zinc-300',
              )}
            />
          </div>
          <div className="space-y-1 min-w-0">
            <label className="text-xs text-zinc-600">Time out</label>
            <input
              type="datetime-local"
              // See "Time in" — same PHT round-trip.
              value={isoToPhtLocal(s.timeOut)}
              onChange={(e) => patch(idx, { timeOut: phtLocalToIso(e.target.value), timePrefilled: false })}
              onBlur={() => onBlurFireSave(idx)}
              className={cn(
                TAP_MD, 'w-full rounded border bg-white px-2 py-1.5',
                s.timePrefilled
                  ? 'border-amber-300 text-zinc-400 italic'
                  : 'border-zinc-300',
              )}
            />
          </div>
        </div>
        {/* §5.9 — the admin matrix greys a pre-filled cell and explains it in a
            `title`. A title is invisible on a phone, so the card says it out
            loud: these times are the post's schedule until someone changes
            them, and they are recorded as such (dar_entries.time_from_schedule)
            rather than passed off as an observation. */}
        {s.timePrefilled && (
          <p className="text-[11px] text-amber-700 -mt-1">
            Times shown are this post&rsquo;s scheduled window, not a recorded
            arrival. Adjust them if the guard reported at a different time.
          </p>
        )}
        {s.guardId === null && (
          <div className="space-y-1">
            <label className="text-xs text-zinc-600">Unmanned reason</label>
            <textarea
              value={s.unmannedReason ?? ''}
              onChange={(e) => patch(idx, { unmannedReason: e.target.value || null })}
              onBlur={() => onBlurFireSave(idx)}
              rows={2}
              className={cn(TAP_MD, 'w-full rounded border border-zinc-300 bg-white px-2 py-1.5')}
            />
          </div>
        )}
        <div className="flex justify-between items-center pt-1 text-xs text-zinc-500">
          <span>
            {/* `dirty` is tested BEFORE `lastSavedAt`: a card that has saved
                once and been edited since is unsaved, and saying "Saved" there
                is the half of §6.1 the supervisor actually sees. */}
            {s.saving ? 'Saving…' : s.dirty ? 'Unsaved' : s.lastSavedAt ? `Saved ${Math.round((Date.now() - s.lastSavedAt) / 1000)}s ago` : ''}
          </span>
          <button
            type="button"
            onClick={() => onBlurFireSave(idx)}
            disabled={!s.dirty || s.saving}
            className={cn(TAP_MD, 'rounded bg-emerald-600 text-white px-3 py-1 disabled:opacity-50')}
          >
            Save now
          </button>
        </div>
        {s.error && !s.conflict && (
          <div className="rounded bg-rose-50 text-rose-800 px-2 py-1 text-xs">{s.error}</div>
        )}
        {s.conflict && (
          <div className="rounded bg-amber-50 text-amber-900 px-2 py-1 text-xs space-y-1">
            <div>
              {s.remote
                ? `Another supervisor changed this row while you were editing — it now reads ${describeSnapshot(s.remote)}. Your edit was not saved.`
                : 'Conflict — another supervisor updated this row.'}
            </div>
            <div className="flex flex-wrap gap-3">
              {/* The card has already re-armed its lock from the server, so
                  this is a single clean write, not another conflict. */}
              <button
                type="button"
                onClick={() => onBlurFireSave(idx)}
                className={cn(TAP_MD, 'underline font-medium')}
              >
                Keep mine
              </button>
              <button
                type="button"
                onClick={() => location.reload()}
                className={cn(TAP_MD, 'underline')}
              >
                Discard mine and reload
              </button>
            </div>
          </div>
        )}
      </div>
    )
  }

  // Single-shift card: post + one shift = one (post, shift) row.
  const renderCard = ({ row, idx }: { row: typeof roster[number]; idx: number }) => {
    const s = states[idx]
    return (
      <div
        key={`${row.post_id}-${row.shift}`}
        id={`dar-card-${row.post_id}-${row.shift}`}
        data-focused={focusIdx === idx ? 'true' : undefined}
        className={cn('rounded-md border bg-white shadow-sm', focusIdx === idx && 'ring-2 ring-sky-400')}
      >
        <button
          type="button"
          onClick={() => applyStates((prev) => prev.map((c, i) => (i === idx ? { ...c, expanded: !c.expanded } : c)))}
          className={cn(TAP_MD, 'w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left')}
        >
          <div className="flex flex-col flex-1 min-w-0">
            <span className="text-xs text-zinc-500 flex items-center gap-1.5">
              <span>{row.shift} · {row.post_code}</span>
              {/* This post has since been deactivated (e.g. an augmentation
                  ended) — the row only survives here because it has an entry
                  on this date. Same badge shape as "Signed" above, muted so
                  it reads as informational rather than actionable. */}
              {row.is_historical && (
                <span
                  className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500"
                  title="This post has been deactivated — shown only because it has an entry on this date"
                >
                  Deactivated
                </span>
              )}
            </span>
            <span className="text-sm font-medium truncate">{row.post_name}</span>
          </div>
          <div className="flex flex-col items-end gap-0.5 text-xs">
            <span className="text-zinc-700 truncate max-w-[140px]">{(s.guardLabel || guardLabel(s.guardId))}</span>
            <span className="flex items-center gap-1">
              {/* Signed marker on the COLLAPSED card. Without it the only cue
                  that the day is already signed is the bar at the very bottom
                  of a long roster — a supervisor who scrolls straight to one
                  post to fix it gets no warning that their edit will be
                  recorded as an amendment until they have already started
                  typing (the amber banner inside needs `dirty`). */}
              {s.wasSubmitted && (
                <span
                  className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700"
                  title="Signed — further edits are recorded as amendments"
                >
                  Signed
                </span>
              )}
              <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-zinc-700">{s.statusCode}</span>
            </span>
          </div>
        </button>
        {s.expanded && (
          <div className="border-t bg-zinc-50/50 px-3 py-3">
            {renderShiftForm(idx)}
          </div>
        )}
      </div>
    )
  }

  // Both-shift card: post header + two stacked shift sections (DS + NS).
  // One expansion controls both shifts so the field DC sees all data for the
  // post in one tap.
  const renderBothShiftCard = (p: BothPost) => {
    const open = expandedPosts.has(p.postId)
    const dsState = states[p.dsIdx]
    const nsState = states[p.nsIdx]
    const focused = focusIdx !== null && (focusIdx === p.dsIdx || focusIdx === p.nsIdx)
    return (
      <div
        key={p.postId}
        id={`dar-card-${p.postId}-DS`}
        data-focused={focused ? 'true' : undefined}
        className={cn('rounded-md border bg-white shadow-sm', focused && 'ring-2 ring-sky-400')}
      >
        <button
          type="button"
          onClick={() => togglePost(p.postId)}
          className={cn(TAP_MD, 'w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left')}
        >
          <div className="flex flex-col flex-1 min-w-0">
            <span className="text-xs text-zinc-500 flex items-center gap-1.5">
              <span>{p.postCode} · Both shifts</span>
              {/* Same signed cue as the single-shift card. Shown when EITHER
                  shift is signed — a post can legitimately have one shift
                  signed and the other not. */}
              {(dsState.wasSubmitted || nsState.wasSubmitted) && (
                <span
                  className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700"
                  title="Signed — further edits are recorded as amendments"
                >
                  Signed
                </span>
              )}
              {/* Same historical marker as the single-shift card — a "both"
                  card only forms when the deactivated post has entries for
                  BOTH shifts, so either index carries the same flag. */}
              {(roster[p.dsIdx]?.is_historical || roster[p.nsIdx]?.is_historical) && (
                <span
                  className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500"
                  title="This post has been deactivated — shown only because it has an entry on this date"
                >
                  Deactivated
                </span>
              )}
            </span>
            <span className="text-sm font-medium truncate">{p.postName}</span>
          </div>
          <div className="flex flex-col items-end gap-0.5 text-xs">
            <span className="text-zinc-700 truncate max-w-[180px]">
              <span className="text-zinc-400">DS:</span> {dsState.guardLabel || guardLabel(dsState.guardId) || '—'}
            </span>
            <span className="text-zinc-700 truncate max-w-[180px]">
              <span className="text-zinc-400">NS:</span> {nsState.guardLabel || guardLabel(nsState.guardId) || '—'}
            </span>
          </div>
        </button>
        {open && (
          <div className="border-t bg-zinc-50/50 px-3 py-3 space-y-4">
            <section className="space-y-2">
              <h4 className="text-xs uppercase tracking-wide font-semibold text-blue-700">
                DS · Day shift
              </h4>
              {renderShiftForm(p.dsIdx)}
            </section>
            <section className="space-y-2 pt-3 border-t border-zinc-200">
              <h4 className="text-xs uppercase tracking-wide font-semibold text-indigo-700">
                NS · Night shift
              </h4>
              {renderShiftForm(p.nsIdx)}
            </section>
          </div>
        )}
      </div>
    )
  }

  // Shift-coverage grouping (Both / Day-only / Night-only) for a given row
  // subset — used both for the flat (no-area) roster and for a single
  // area's row subset inside AreaGroups below.
  const renderGroups = (rows: RosterRow[]) => {
    const groups = computeGroups(rows)
    return groups.map((g) => (
      <section key={g.label} className="space-y-2">
        <h2 className="text-xs uppercase tracking-wide font-medium text-zinc-500 px-1">
          {g.label}{' '}
          <span className="text-zinc-400 normal-case font-normal">
            ({g.items.length} {g.items.length === 1 ? 'post' : 'posts'})
          </span>
        </h2>
        <div className="space-y-2.5">
          {g.kind === 'both'
            ? g.items.map(renderBothShiftCard)
            : g.items.map(renderCard)}
        </div>
      </section>
    ))
  }

  const hasAreas = roster.some((r) => r.area_id != null)

  // The cards sit in a disabled fieldset while a submit runs (a plain block fieldset — NOT `display: contents`, which would
  // drop the `space-y` margins); the submit bar stays outside it. The step replaces the body while it is open.
  const frame = (cards: ReactNode) => (
    <div className="space-y-4">
      <div className={cn('space-y-4', filing.active && 'hidden')}>
        <HeldForOfficeNotice held={heldGuards} />
        <fieldset disabled={frozen} className="min-w-0 border-0 p-0 m-0 space-y-4">{cards}</fieldset>
        {submitBar}
      </div>
      {filing.step}
      {filingNote && <p role="status" className="rounded bg-amber-50 px-2 py-1.5 text-xs text-amber-900">{filingNote}</p>}
    </div>
  )

  if (!hasAreas) return frame(renderGroups(roster))

  // Own-area-first: default-collapse areas the signed-in supervisor doesn't
  // lead/man, so they land on their own area first. `area_lead_post_id` is
  // stamped on every row of an area (the resolved lead post for that
  // area+shift) — if the supervisor mans that lead post, they "own" the
  // area. If they own none (admin, or not on the roster), collapse nothing
  // — a safe fallback, never a fully-collapsed screen.
  const mannedPostIds = new Set(
    roster.filter((r) => leadEmployeeId != null && r.guard_id === leadEmployeeId).map((r) => r.post_id),
  )
  const ownedAreas = new Set<string>()
  for (const r of roster) {
    if (r.area_id && r.area_lead_post_id && mannedPostIds.has(r.area_lead_post_id)) {
      ownedAreas.add(r.area_id)
    }
  }
  // The area holding the ?guard= target always opens, or the scroll would
  // aim at a card that is not in the DOM.
  const focusAreaId = focusGuardId
    ? roster.find((r) => r.guard_id === focusGuardId)?.area_id ?? null
    : null
  const defaultCollapsed = (areaId: string | null) =>
    ownedAreas.size > 0 && areaId != null && !ownedAreas.has(areaId) && areaId !== focusAreaId

  return frame(
    <AreaGroups
      rows={roster}
      leadPostName={(postId) => roster.find((r) => r.post_id === postId)?.post_name ?? null}
      renderArea={(areaRows) => <div className="space-y-4">{renderGroups(areaRows)}</div>}
      defaultCollapsed={defaultCollapsed}
    />,
  )
}
