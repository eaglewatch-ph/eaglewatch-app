// The words and the deep link of a 7th-day duty notice (`notifications.kind` = `seven_day.<event>`, written by seven_day_deliver and, for `upcoming`, seven_day_notify_upcoming). Pure: shared by the bell
// (render-personal), the email sweep and the tests. The payload holds ids, dates and names only, never a reason or a note, so nothing here can leak free text.
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { UUID_RE } from '@/lib/uuid'

export const SEVEN_DAY_NOTICE_EVENTS = [
  'created', 'restored', 'site_changed', 'overdue', 'voided', 'submitted', 'resubmitted', 'advance_submitted', 'advance_resubmitted', 'advance_applied',
  'approved', 'returned', 'rejected', 'reopened', 'repeat', 'upcoming',
] as const
export type SevenDayNoticeEvent = (typeof SEVEN_DAY_NOTICE_EVENTS)[number]

const KIND_PREFIX = 'seven_day.'
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

export function isSevenDayNoticeKind(kind: string): boolean {
  return kind.startsWith(KIND_PREFIX) && (SEVEN_DAY_NOTICE_EVENTS as readonly string[]).includes(kind.slice(KIND_PREFIX.length))
}

type Payload = Record<string, unknown>
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID_RE.test(v) ? v : null)
const day = (v: unknown): string | null => (typeof v === 'string' && ISO_DATE.test(v) ? formatShortDatePHT(v) : null)

function whenText(p: Payload): string {
  const a = day(p.first_work_date)
  const b = day(p.last_work_date)
  if (!a) return ''
  return b && b !== a ? ` (${a} to ${b})` : ` (${a})`
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
/** "January 2027" from a YYYY-MM-DD month key (the work month a repeat flag is about, never the month the notice is read in); null when it is not one. */
function monthText(v: unknown): string | null {
  if (typeof v !== 'string' || !ISO_DATE.test(v)) return null
  const name = MONTH_NAMES[Number(v.slice(5, 7)) - 1]
  return name ? `${name} ${v.slice(0, 4)}` : null
}

/** What a decided or waiting status is called in a notice; anything else reads as "decided". */
const STATUS_WORDS: Record<string, string> = { approved: 'approved', rejected: 'rejected' }

function daysText(p: Payload): string {
  const n = num(p.day_count)
  return n === 1 ? '1 day' : `${n || 'Some'} days`
}

/** How many guards one waiting-for-approval notice is about (seven_day_deliver_group counts them); 0 for a payload written before it did. */
const guardCount = (p: Payload): number => num(p.guard_count)
const guardsText = (n: number): string => (n === 1 ? '1 guard' : `${n} guards`)
/** More than one case (a guard's streak) waits behind the notice, so no single case link covers it; a payload without `case_count` is judged by its guards. */
const severalCases = (p: Payload): boolean => (num(p.case_count) || guardCount(p)) > 1

/** "Sent by <submitter>. Guards: <name>; <name>; and N more. D days in all." for one notice about several cases (names are stored "Last, First", so semicolons part them). */
function severalCasesBody(p: Payload): string {
  const guards = Array.isArray(p.guards) ? (p.guards as Payload[]) : []
  const names = guards.map((g) => str(g.name)).filter((n): n is string => !!n).slice(0, 2)
  const more = guardCount(p) - names.length
  const list = names.length ? `${guardCount(p) === 1 ? 'Guard' : 'Guards'}: ${names.join('; ')}${more > 0 ? `; and ${more} more` : ''}. ` : ''
  const by = str(p.submitted_by_name)
  return `${by ? `Sent by ${by}. ` : ''}${list}${daysText(p)} in all.`
}

/** Short plain-English title and body for a 7th-day duty notice. An unknown event is a neutral card, never a throw. */
export function sevenDayNoticeCopy(kind: string, payload: Payload | null): { title: string; body: string } {
  const p = payload ?? {}
  const guard = str(p.guard_name) ?? 'a guard'
  const site = str(p.detachment_name)
  const at = site ? ` at ${site}` : ''
  const event = kind.startsWith(KIND_PREFIX) ? kind.slice(KIND_PREFIX.length) : kind
  switch (event) {
    case 'created': {
      const count = num(p.guard_count)
      const guards = Array.isArray(p.guards) ? (p.guards as Payload[]) : []
      const names = guards.map((g) => str(g.name)).filter((n): n is string => !!n)
      const more = num(p.more)
      const list = names.length ? ` ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}.` : ''
      return {
        title: count === 1 ? '1 guard needs a 7th-day duty reason' : `${count || 'Some'} guards need a 7th-day duty reason`,
        body: `${site ? `${site}: ` : ''}7th straight duty day reached.${list} Give the reason for each day.`,
      }
    }
    case 'restored':
      return { title: 'A 7th-day duty day counts again', body: `${guard}${at}${whenText(p)} counts as a 7th-day duty again. A fresh reason is needed.` }
    case 'site_changed':
      return { title: '7th-day duty day moved to your site', body: `${guard}${at}${whenText(p)} was moved to this site by a record correction. A fresh reason is needed.` }
    case 'overdue':
      return { title: 'Still waiting for a 7th-day duty reason', body: `${guard}${at}${whenText(p)} has waited over 48 hours for a reason. Please send it.` }
    case 'voided':
      return { title: 'A decided 7th-day duty day no longer counts', body: `${guard}${at}${whenText(p)} was ${STATUS_WORDS[str(p.was) ?? ''] ?? 'decided'}, but a record correction means it is no longer a 7th-day duty.` }
    case 'submitted':
      if (severalCases(p)) return { title: `${guardsText(guardCount(p))} waiting for 7th-day duty approval`, body: severalCasesBody(p) }
      return { title: '7th-day duty reason waiting for approval', body: `${guard}${at}: ${daysText(p)}${whenText(p)} waiting for an approver.` }
    case 'resubmitted':
      if (severalCases(p)) return { title: `Returned 7th-day duty reasons sent again for ${guardsText(guardCount(p))}`, body: severalCasesBody(p) }
      return { title: 'Returned 7th-day duty reason resubmitted', body: `${guard}${at}: ${daysText(p)}${whenText(p)} waiting for an approver again.` }
    case 'advance_submitted':
      return { title: 'Advance 7th-day duty request waiting', body: `${guard}${at}: a request for the coming 7th duty day${whenText(p)} is waiting for an approver.` }
    case 'advance_resubmitted':
      return { title: 'Advance 7th-day duty request resubmitted', body: `${guard}${at}: the corrected request${whenText(p)} is waiting for an approver again.` }
    case 'advance_applied': {
      const matched = `${guard}${at}${whenText(p)}: the advance request was matched to the 7th duty day`
      const status = str(p.applied_status)
      const rest = status === 'approved' ? ' and its approval now applies.'
        : status === 'rejected' ? ' and its rejection now applies.'
        : status === 'for_approval' ? ' and is still waiting for an approver.'
        : status === 'returned' ? ' and is still returned for correction.'
        : '.'
      return { title: 'Advance request applied to a duty day', body: `${matched}${rest}` }
    }
    case 'approved':
      return { title: '7th-day duty reason approved', body: `${guard}${at}: ${daysText(p)}${whenText(p)} approved.` }
    case 'returned':
      return { title: '7th-day duty reason returned', body: `${guard}${at}: ${daysText(p)}${whenText(p)} returned with a note. Fix the reason and send it again.` }
    case 'rejected':
      return { title: '7th-day duty reason rejected', body: `${guard}${at}: ${daysText(p)}${whenText(p)} rejected. The days are marked for discipline.` }
    case 'reopened':
      return { title: '7th-day duty decision reopened', body: `${guard}${at}: ${daysText(p)}${whenText(p)} reopened and waiting for a new decision.` }
    case 'repeat': {
      const month = monthText(p.event_month)
      return { title: `Third 7th-day duty streak in ${month ?? 'one month'}`, body: `${guard} reached a third separate 7th-day duty streak in ${month ?? 'one month'}. Flagged for discipline review.` }
    }
    case 'upcoming': {
      const next = day(p.first_work_date)
      return { title: `Day 6 of straight duty: ${guard}`, body: `${str(p.guard_name) ?? 'A guard'}${at} is on a 6th straight duty day. Working the next day${next ? ` (${next})` : ''} makes it a 7th-day duty: arrange a reliever, or send an advance request.` }
    }
    default:
      return { title: '7th-day duty update', body: 'There is an update on a 7th-day duty case.' }
  }
}

const CLIENT_SEGMENT: Record<string, string> = { mcdonalds: 'mcdonalds', 'planet-sports': 'planet-sports' }

/** Where the notice opens: the repeat flag → the guard's history; the batch notice → the tab filtered to that site; the day-6 notice → that tab at its "Coming up" list; a waiting notice about several cases → the approvals page, filtered to their SA; everything else → the tab with the case open. */
export function sevenDayNoticeHref(kind: string, payload: Payload | null): string | null {
  const p = payload ?? {}
  const event = kind.startsWith(KIND_PREFIX) ? kind.slice(KIND_PREFIX.length) : kind
  if (event === 'repeat') {
    const g = uuid(p.guard_id)
    return g ? `/dashboard/employees/${g}/deviations` : null
  }
  if ((event === 'submitted' || event === 'resubmitted') && severalCases(p)) {
    const sa = uuid(p.sa_id)
    const approvals = '/dashboard/reports/securityassistant/seven-day-approvals'
    return sa ? `${approvals}?sa=${sa}` : approvals
  }
  const seg = typeof p.client_kind === 'string' ? CLIENT_SEGMENT[p.client_kind] : undefined
  if (!seg) return null
  const base = `/dashboard/reports/securityassistant/${seg}/seven-day-duty`
  if (event === 'created') {
    const d = uuid(p.detachment_id)
    return d ? `${base}?detachment=${d}` : base
  }
  if (event === 'upcoming') {
    const d = uuid(p.detachment_id)
    return `${d ? `${base}?detachment=${d}` : base}#coming-up`
  }
  if (event.startsWith('advance_')) return base
  const duty = uuid(p.duty_id)
  return duty ? `${base}?case=${duty}` : base
}
