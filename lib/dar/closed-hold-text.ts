// lib/dar/closed-hold-text.ts
//
// Client-safe wording and rules for the closed-pay hold (#2968): a DAR line that would have overwritten a closed-payroll time record at another
// site is HELD for the office (dtr_source_conflicts, resolution 'held_closed_period'). No server-only imports: the office tab, both report forms and the
// writers' loaders all use these.
import { formatDatePHT, formatPhtTimeIso } from '@/lib/datetime/pht'
import { isNonWorkingStatus } from '@/lib/dtr/hours'

/**
 * PostgREST PGRST202: the requested RPC does not exist (#3091's migration is not applied). The screen then behaves as if the feature were off: no Held or
 * History tab, no filer notice, no error message. Never 42883: that comes from inside an installed function (a missing helper) and is a real failure.
 */
export const isMissingFunction = (code: string | null | undefined): boolean => code === 'PGRST202'

/** A hold the report's own site should hear about: B's filer, or the badge on B's report. `state` is what dar_report_closed_holds returns. */
export type HeldGuard = {
  guardId: string
  guardName: string
  /** The site A: the one whose closed payroll keeps the guard's time. */
  closedSiteName: string
  state: 'held' | 'no_time_record'
}

/** Payroll pays `hours_rendered ?? hours_worked`, and 0 for a day-off, absent or leave cell (lib/dtr/hours.ts): the screen shows the same number, never the stored prior_* values. */
export function holdHours(c: { status?: string | null; hoursRendered: number | null; hoursWorked: number | null } | null): number | null {
  if (!c) return null
  if (isNonWorkingStatus(c.status)) return 0
  return c.hoursRendered ?? c.hoursWorked ?? null
}

export const hoursText = (h: number | null): string => (h === null ? 'no hours' : `${h.toFixed(2)} hours`)

/** "9:00 AM–5:00 PM"; either end missing reads "not set". */
export function inOutText(timeIn: string | null, timeOut: string | null): string {
  const t = (v: string | null) => (v ? formatPhtTimeIso(v) : 'not set')
  return `${t(timeIn)}–${t(timeOut)}`
}

/** The toast a writer shows right after a save that created or refreshed a hold. `siteName` = the site that just saved ("this site" when unknown). */
export function heldToastText(h: HeldGuard, o: { workDate: string; siteName?: string | null; admin?: boolean }): string {
  const day = formatDatePHT(o.workDate)
  const here = o.siteName || 'this site'
  const head = h.state === 'no_time_record'
    ? `Saved. ${h.guardName} is held for the office: ${h.closedSiteName}'s time record for ${h.guardName} on ${day} was removed.`
    : `Saved. ${h.guardName} is held for the office: ${h.guardName}'s time on ${day} stays at ${h.closedSiteName} until the office decides.`
  const tail = ` ${h.guardName} is not paid at ${here} for that day unless the office counts them here.`
  return `${head}${tail}${o.admin ? ' Sort it out on the DAR dashboard → Held: closed payroll.' : ''}`
}

export function heldToastTexts(list: HeldGuard[], o: { workDate: string; siteName?: string | null; admin?: boolean }): string[] {
  return list.map(h => heldToastText(h, o))
}

/** The badge a report shows on the held guard's line after a reload. */
export function heldBadgeText(h: Pick<HeldGuard, 'closedSiteName' | 'state'>): string {
  return h.state === 'no_time_record'
    ? `Held for the office: ${h.closedSiteName}'s time record was removed.`
    : `Held for the office: time stays at ${h.closedSiteName} until the office decides.`
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// History chips (Rev 3 + Rev 5 P2-2)

export type HistoryChipInput = {
  resolution: string
  outcome: string | null
  wasManuallyEdited: boolean
  detachmentId: string | null
  detachmentName: string | null
  attemptDetachmentId: string | null
  attemptDetachmentName: string | null
  closedOverrideSites: string[]
}

const REMOVED_SITE = '(removed site)'

/** Site names for the uuids a resolved hold's closed_override_sites holds: A and B are known from the row; anything else reads "another site". */
export function closedSiteNames(r: Pick<HistoryChipInput, 'detachmentId' | 'detachmentName' | 'attemptDetachmentId' | 'attemptDetachmentName' | 'closedOverrideSites'>): string[] {
  return r.closedOverrideSites.map(id =>
    id === r.detachmentId ? (r.detachmentName ?? REMOVED_SITE)
    : id === r.attemptDetachmentId ? (r.attemptDetachmentName ?? REMOVED_SITE)
    : 'another site')
}

/** One chip per row. "Kept (hand-edited)" only when the cell was hand-edited: every other kept_prior is "Prior record kept" (the DAR may simply not own the day). */
export function historyChip(r: HistoryChipInput): string {
  if (r.resolution === 'overwritten') return 'Replaced'
  if (r.resolution === 'kept_prior') return r.wasManuallyEdited ? 'Kept (hand-edited)' : 'Prior record kept'
  // held_closed_period, resolved (open holds are on the Held tab, never here)
  if (r.outcome === 'kept_at_holder') return `Office kept at ${r.detachmentName ?? REMOVED_SITE}`
  if (r.outcome === 'counted_at_attempt') {
    const changed = closedSiteNames(r)
    return `Office counted at ${r.attemptDetachmentName ?? REMOVED_SITE}${changed.length ? ` (closed pay changed: ${changed.join(', ')})` : ''}`
  }
  if (r.outcome === 'closed_stale') return 'Closed (already sorted)'
  return 'Held'
}

/** Rows per page on the History tab. */
export const HISTORY_PAGE_SIZE = 25

export const SOURCE_LABEL: Record<string, string> = { soundoff: 'Sound-off', dar: 'DAR' }
export const sourceLabel = (s: string | null): string => (s ? (SOURCE_LABEL[s] ?? s) : 'No source')
