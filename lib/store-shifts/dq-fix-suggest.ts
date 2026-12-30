// lib/store-shifts/dq-fix-suggest.ts
//
// Pure suggestion rule for the store-shifts Data-quality "Fix" dialog. Given
// one DqItem and the evidence for its store, returns the primary fix, the
// alternatives, human-readable evidence lines and warnings. Output is plain
// data (crosses the server→client boundary). Decision table: spec §1.2.

import type { DqItem } from './manpower-rollup'
import { hhmm, EVIDENCE_LOOKBACK_DAYS, type EvShift, type ShiftEvidence } from './dq-evidence'
import { addHoursToTime, hoursBetween } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

export interface StoreEvidence {
  detId: string
  status: string
  hasLiveRequirement: boolean
  /** The store runs on its saved guard count: active, no permanent IDOF covers it, saved DS + NS > 0 (#2385). */
  savedCount: boolean
  /** Saved day / night guard counts, for the evidence line (only meaningful when `savedCount`). */
  savedDs?: number
  savedNs?: number
  latestDecreaseStart: string | null
  slotCount: number
  window: Record<EvShift, { start: string | null; end: string | null }>
  authorizedHours: Record<EvShift, number[]>
  shifts: Record<EvShift, ShiftEvidence>
}

export type FixAction =
  | 'fill_window' | 'clear_window' | 'terminate'
  | 'file_idof_increase' | 'file_idof_decrease'
  | 'resolve_drift' | 'open_link'
export type FixSection = 'master-lists' | 'clients'

export interface FixOption {
  action: FixAction
  label: string
  shift: EvShift
  section: FixSection
  window?: { start: string; end: string }
  endDate?: string
  slotCount?: number
  href?: string
  /** clear_window only: the window the dialog is showing (HH:MM or null), sent as clearDutyWindow's `expected`. */
  expected?: { start: string | null; end: string | null }
  /** terminate only: the status the dialog was opened on, sent as terminateDetachmentFromDq's `expectedStatus`. */
  expectedStatus?: string
}

export interface DqFix {
  key: string
  detId: string
  store: string
  shift: EvShift
  primary: FixOption
  alternatives: FixOption[]
  evidence: string[]
  warnings: string[]
  saNote: string | null
}

/** The message for the store's SA when an authorized shift has no sound-offs. ONE builder shared by
 *  the dialog's copyable note (suggestFix) and the "Notify SA" sender
 *  (lib/store-shifts/dq-notify-sa.ts), so the text on screen and the text actually sent can never drift. */
export function buildSaNote(store: string, shift: EvShift): string {
  return `Hi — ${store} is authorized for a ${shift} shift guard, but no ${shift} sound-offs have been filed in the last ${EVIDENCE_LOOKBACK_DAYS} days. Is the ${shift} post still active, and what are its hours?`
}

export interface SuggestCtx {
  today: string
  dashboardPath: string
  hasDrift: boolean
  /** Day-only client: there is no night shift, so a night window can never be filled. */
  dayOnly: boolean
}

const CONVENTIONAL_START: Record<EvShift, number> = { day: 6, night: 18 }
const FALLBACK_HOURS = 12

export function dqFixKey(item: Pick<DqItem, 'detId' | 'shift' | 'kind'>): string {
  return `${item.detId}:${item.shift}:${item.kind}`
}

// HH:MM view of a stored time ('HH:MM:SS'); null and '' are both "blank".
const hm = (v: string | null | undefined): string | null => (v ? v.slice(0, 5) : null)

function rateFor(shift: EvShift, ev: StoreEvidence): number {
  const rates = ev.authorizedHours[shift]
  return rates.length > 0 ? Math.min(...rates) : FALLBACK_HOURS
}

export type EndBasis = 'rate' | 'min_rate' | 'clock_out' | 'fallback'

/** ONE code path for the window and the label that explains its end (spec §5.3), so
 *  the backfill's evidence line can never disagree with the window it shows. */
export function suggestWindowDetailed(shift: EvShift, ev: StoreEvidence): { start: string; end: string; endBasis: EndBasis } {
  const startHour = ev.shifts[shift].modalStartHour ?? CONVENTIONAL_START[shift]
  const start = hhmm(startHour)
  const rates = ev.authorizedHours[shift]
  const distinct = new Set(rates).size
  const modalEnd = ev.shifts[shift].modalEndHour
  // Spec §1.2: a single authorized rate wins; otherwise (several, or none — temporary-only
  // authorization has no permanent rate) the guards' usual clock-out decides.
  if (distinct !== 1 && modalEnd != null) return { start, end: hhmm(modalEnd), endBasis: 'clock_out' }
  const endBasis: EndBasis = rates.length === 0 ? 'fallback' : distinct === 1 ? 'rate' : 'min_rate'
  // addHoursToTime returns 'HH:MM:SS'; this feature's contract is 'HH:MM' (backfill validator, <input type="time">).
  return { start, end: addHoursToTime(start, rateFor(shift, ev)).slice(0, 5), endBasis }
}

export function suggestWindow(shift: EvShift, ev: StoreEvidence): { start: string; end: string } {
  const { start, end } = suggestWindowDetailed(shift, ev)
  return { start, end }
}

export function idofNewHref(
  detId: string,
  p: { shift: EvShift; req: 'increase' | 'decrease'; hours?: number; start: string; next: string; ds?: number; ns?: number },
): string {
  const q = new URLSearchParams({ fromDq: '1', shift: p.shift, req: p.req })
  if (p.hours != null) q.set('hours', String(p.hours))
  if (p.ds != null && p.ns != null) { q.set('ds', String(p.ds)); q.set('ns', String(p.ns)) }
  q.set('start', p.start)
  q.set('next', p.next)
  return `/dashboard/admin/clients/detachments/${detId}/idofs/new?${q.toString()}`
}

function detachmentHref(detId: string): string {
  return `/dashboard/admin/clients/detachments/${detId}`
}

function evidenceLines(shift: EvShift, ev: StoreEvidence): string[] {
  const s = ev.shifts[shift]
  const lines = [`${s.soundoffs45d} ${shift} sound-off${s.soundoffs45d === 1 ? '' : 's'} in ${EVIDENCE_LOOKBACK_DAYS} days`]
  if (s.modalStartHour != null) lines.push(`start time that fits best: ${hhmm(s.modalStartHour)}`)
  if (s.modalEndHour != null) lines.push(`clock-out usually ${hhmm(s.modalEndHour)}`)
  const rates = ev.authorizedHours[shift]
  if (rates.length > 0) lines.push(`authorized ${rates.map((r) => `${r}h`).join(', ')}`)
  const w = ev.window[shift]
  if (w.start && w.end) lines.push(`scheduled ${w.start.slice(0, 5)}–${w.end.slice(0, 5)}`)
  if (s.lastSoundoffDate) lines.push(`last sound-off ${s.lastSoundoffDate}`)
  return lines
}

export function suggestDqFix(item: DqItem, ev: StoreEvidence, ctx: SuggestCtx): DqFix {
  const shift = item.shift
  const base = { key: dqFixKey(item), detId: item.detId, store: item.store, shift }
  const evidence = evidenceLines(shift, ev)
  const warnings: string[] = []
  let saNote: string | null = null

  const fileIdof = (req: 'increase' | 'decrease', label: string, hours?: number, onShift: EvShift = shift, counts?: { ds: number; ns: number }): FixOption => ({
    action: req === 'increase' ? 'file_idof_increase' : 'file_idof_decrease',
    label, shift: onShift, section: 'clients',
    href: idofNewHref(item.detId, {
      shift: onShift, req, hours: hours ?? rateFor(onShift, ev), start: ctx.today, next: ctx.dashboardPath, ...counts,
    }),
  })
  const clearWindow: FixOption = {
    action: 'clear_window', label: `Remove the ${shift} shift times`, shift, section: 'master-lists',
    expected: { start: hm(ev.window[shift].start), end: hm(ev.window[shift].end) },
  }
  const openLink: FixOption = { action: 'open_link', label: 'Open the store page', shift, section: 'clients', href: detachmentHref(item.detId) }

  // A night post on a day-only client: the backfill rejects night times there, so a fill primary could never succeed.
  // The only real fix is to file the reduction. Not on a saved-count store: one permanent row makes the ledger drop the
  // saved DAY count too (idofCoversStore), so the lone night decrease is never offered there.
  const removeNightPost = (): DqFix => {
    if (ev.savedCount) warnings.push('This store runs on its saved guard count, not on a guard order, so a reduction should not be filed on its own. Sort out its guard orders on the store page.')
    return {
      ...base,
      primary: ev.savedCount ? openLink : fileIdof('decrease', 'This client has no night shift — file a reduction'),
      alternatives: [],
      evidence: [...evidence, 'day-only client'], warnings, saNote,
    }
  }

  switch (item.kind) {
    case 'night_idof_dayonly':
      return removeNightPost()
    case 'idof_no_window': {
      if (shift === 'night' && ctx.dayOnly) return removeNightPost()
      // No start with a clock-in time: offer no times at all (never the conventional 06:00 / 18:00), as the bulk fill dialog does.
      const noStarts = ev.shifts[shift].soundoffs45d === 0
      const window = ev.shifts[shift].modalStartHour == null ? undefined : suggestWindow(shift, ev)
      // Exactly one of start/end set: the backfill only fills fully-blank shifts,
      // so fill_window would be a dead end — send the user to fix it by hand.
      const w = ev.window[shift]
      const halfFilled = !!w.start !== !!w.end
      if (halfFilled) warnings.push(`The ${shift} shift times are half-filled (start or end missing) — fix them on the store page.`)
      if (noStarts) {
        warnings.push(`No ${shift} sound-offs in the last ${EVIDENCE_LOOKBACK_DAYS} days — confirm with the SA before scheduling this shift.`)
        saNote = buildSaNote(item.store, shift)
      }
      // Same ledger rule as removeNightPost: a lone reduction on a saved-count store also drops the other shift's saved guards.
      const dropsOtherShift = ev.savedCount && ((shift === 'day' ? ev.savedNs : ev.savedDs) ?? 0) > 0
      return {
        ...base,
        primary: halfFilled
          ? openLink
          : { action: 'fill_window', label: window ? `Add ${shift} shift times ${window.start}–${window.end}` : `Add ${shift} shift times`, shift, section: 'master-lists', window },
        alternatives: !dropsOtherShift ? [fileIdof('decrease', `The ${shift} post was cut — file a reduction`)] : halfFilled ? [] : [openLink],
        evidence, warnings, saNote,
      }
    }
    case 'window_no_idof': {
      if (!ev.hasLiveRequirement) {
        const lastSo = [ev.shifts.day.lastSoundoffDate, ev.shifts.night.lastSoundoffDate]
          .filter((d): d is string => d != null).sort().at(-1) ?? null
        // Never suggest a future date (a decrease can start later): the action refuses those.
        const candidate = ev.latestDecreaseStart ?? lastSo ?? ctx.today
        const endDate = candidate < ctx.today ? candidate : ctx.today
        if (ev.latestDecreaseStart) evidence.push(`authorization reduced to zero from ${ev.latestDecreaseStart}`)
        else evidence.push('no remaining authorization on any shift')
        if (ev.slotCount > 0) evidence.push(`${ev.slotCount} guard slot${ev.slotCount === 1 ? '' : 's'} still listed`)
        return {
          ...base,
          primary: { action: 'terminate', label: `Terminate store (termination date ${endDate})`, shift, section: 'clients', endDate, slotCount: ev.slotCount, expectedStatus: ev.status },
          alternatives: [clearWindow],
          evidence, warnings, saNote,
        }
      }
      // No authorized rate on this shift (that is why it is flagged): size the increase to the existing window, not the 12h fallback.
      const w = ev.window[shift]
      const windowHours = ev.authorizedHours[shift].length === 0 && w.start && w.end
        ? Math.min(24, Math.max(1, Math.round(hoursBetween(w.start, w.end))))
        : undefined
      const increase = fileIdof('increase', `File an IDOF for the ${shift} post`, windowHours)
      const working = ev.shifts[shift].soundoffs45d > 0
      return {
        ...base,
        primary: working ? increase : clearWindow,
        alternatives: working ? [clearWindow] : [increase],
        evidence, warnings, saNote,
      }
    }
    case 'no_idof': {
      // A saved-count store has a window but no IDOF: the fix is the guard order for the saved count (#2385).
      // Without savedCount this falls back to the generic open-the-store link, as before.
      if (!ev.savedCount) return { ...base, primary: openLink, alternatives: [], evidence, warnings, saNote }
      // The no_idof item is always 'day': a night-only saved count (DS 0 / NS 1) files the night IDOF, sized from the night window.
      const savedShift: EvShift = (ev.savedDs ?? 0) === 0 && (ev.savedNs ?? 0) > 0 ? 'night' : shift
      const w = ev.window[savedShift]
      const windowHours = w.start && w.end ? Math.min(24, Math.max(1, Math.round(hoursBetween(w.start, w.end)))) : undefined
      return {
        ...base,
        primary: fileIdof('increase', 'File a guard order (IDOF) for the saved count', windowHours, savedShift, { ds: ev.savedDs ?? 0, ns: ev.savedNs ?? 0 }),
        alternatives: [openLink],
        evidence: [...evidence, `runs on the saved guard count (DS ${ev.savedDs ?? 0} / NS ${ev.savedNs ?? 0}), no IDOF`],
        warnings, saNote,
      }
    }
    case 'hours_drift':
      return {
        ...base,
        primary: ctx.hasDrift
          ? { action: 'resolve_drift', label: 'Resolve hours mismatch', shift, section: 'master-lists' }
          : openLink,
        alternatives: [], evidence, warnings, saNote,
      }
    default:
      return { ...base, primary: openLink, alternatives: [], evidence, warnings, saNote }
  }
}
