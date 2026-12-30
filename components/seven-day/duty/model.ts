// The to-do list of the 7th-Day Duty page: which block each open case belongs to. Pure: `today` is the server's PHT date.
import { addDaysPHT } from '@/lib/datetime/pht'
import { approvalKey } from '@/lib/seven-day/approvals'
import { asksForReliever } from '@/lib/seven-day/presets'
import type { SevenDayDay, SevenDayGroup, SevenDaySubmission } from '@/lib/seven-day/types'
import { MAX_DAYS_PER_WRITE, guardLabel } from '../helpers'

export type ToDoCase = {
  key: string
  group: SevenDayGroup
  /** The open days a reason would be filed for, oldest first. */
  days: SevenDayDay[]
  /** The newest reason on a day listed for this viewer. */
  last: SevenDaySubmission | null
  tooMany: boolean
  /** The block it is listed in; null = a case opened from a link. */
  block: keyof ToDoLists | null
}
export type ToDoLists = { confirm: ToDoCase[]; fresh: ToDoCase[]; older: ToDoCase[]; returned: ToDoCase[] }

const isOpen = (d: SevenDayDay) => d.status === 'pending_sa' || d.status === 'returned'
const isFiled = (d: SevenDayDay) => d.status === 'for_approval' || d.status === 'approved'

export function newestReason(days: readonly SevenDayDay[]): SevenDaySubmission | null {
  let best: SevenDaySubmission | null = null
  for (const d of days) {
    const s = d.current_submission
    if (s && (!best || s.created_at > best.created_at)) best = s
  }
  return best
}

type SaidReason = Pick<SevenDaySubmission, 'reason_preset' | 'reason_text' | 'reliever_asked'>

/** The same reason in the same words with the same reliever answer, whichever filing carries it. */
export function sameReason(a: SaidReason | null, b: SaidReason | null): boolean {
  return !!a && !!b && a.reason_preset === b.reason_preset && a.reason_text === b.reason_text && (a.reliever_asked ?? null) === (b.reliever_asked ?? null)
}

/** "Still on duty. Is the reason the same?": may `last` be filed again for the open days, with one tap? */
function sameReasonStands(
  listed: readonly SevenDayDay[], offSite: readonly SevenDayDay[], open: readonly SevenDayDay[], last: SevenDaySubmission, today: string,
): boolean {
  const carries = (d: SevenDayDay) => d.current_submission?.id === last.id
  const carrying = listed.filter(carries)
  // One reason can cover days at several sites: a no on any of them is a no to the words.
  return carrying.every(isFiled) && offSite.filter(carries).every(isFiled)
    // Filed before the form asked about a reliever: one tap would file it unanswered again, so the form asks.
    && !(asksForReliever(last.reason_preset) && last.reliever_asked == null)
    // A reason only goes forward: it must stand on an earlier duty day than every open one.
    && open.every((d) => d.work_date > carrying[0].work_date)
    // A night guard's last duty date is yesterday until the evening.
    && listed[listed.length - 1].work_date >= addDaysPHT(today, -1)
    // A manager turned a day down after this reason was given.
    && !listed.some((d) => (d.status === 'returned' || d.status === 'rejected') && !(d.current_decision && d.current_decision.created_at <= last.created_at))
    // A day just filed and not re-read yet: the newest reason is not known.
    && !listed.some((d) => isFiled(d) && !d.current_submission)
    // An older day's waiting reason was changed, so the newest filing is not the latest day's: its words must not pass over a later day's.
    && ![...listed, ...offSite].some((d) => isFiled(d) && d.current_submission && d.work_date > carrying[carrying.length - 1].work_date && !sameReason(d.current_submission, last))
    // Someone gave a newer reason at a site that is not on this list.
    && !offSite.some((d) => d.current_submission && d.current_submission.created_at > last.created_at)
}

const byDate = (a: SevenDayDay, b: SevenDayDay) => a.work_date.localeCompare(b.work_date) || a.id.localeCompare(b.id)
const byName = (a: ToDoCase, b: ToDoCase) => guardLabel(a.group).localeCompare(guardLabel(b.group)) || a.key.localeCompare(b.key)
const oldestFirst = (a: ToDoCase, b: ToDoCase) => a.days[0].work_date.localeCompare(b.days[0].work_date) || byName(a, b)
const newestFirst = (a: ToDoCase, b: ToDoCase) => b.days[b.days.length - 1].work_date.localeCompare(a.days[a.days.length - 1].work_date) || byName(a, b)

/**
 * `fileSites` = where the viewer may file, `saSites` = the chosen SA's sites (null = no limit); a streak can span sites, and only days inside
 * both are listed. A chosen store narrows the days to file, not what is known about the case. Each case sits in the first block that fits.
 */
export function buildToDo(
  groups: readonly SevenDayGroup[],
  o: { today: string; fileSites: string[] | null; saSites: string[] | null; detachmentId: string; overdueOnly: boolean },
): ToDoLists {
  const lists: ToDoLists = { confirm: [], fresh: [], older: [], returned: [] }
  const within = (sites: string[] | null, d: SevenDayDay) => !sites || sites.includes(d.detachment_id)
  for (const group of groups) {
    const live = group.days.filter((d) => d.status !== 'void').sort(byDate)
    const listed = live.filter((d) => within(o.fileSites, d) && within(o.saSites, d))
    const days = listed.filter((d) => isOpen(d) && (!o.detachmentId || d.detachment_id === o.detachmentId))
    if (days.length === 0) continue
    // The database may have picked this streak as overdue by a day that is not listed here.
    const overdue = days.some((d) => d.overdue)
    if (o.overdueOnly && !overdue) continue
    const last = newestReason(listed)
    const block = days.some((d) => d.status === 'returned') ? 'returned'
      : last && sameReasonStands(listed, live.filter((d) => !listed.includes(d)), days, last, o.today) ? 'confirm'
        : overdue ? 'older' : 'fresh'
    lists[block].push({ key: approvalKey(group), group, days, last, tooMany: days.length > MAX_DAYS_PER_WRITE, block })
  }
  lists.confirm.sort(byName)
  lists.fresh.sort(newestFirst)
  lists.older.sort(oldestFirst)
  lists.returned.sort(oldestFirst)
  return lists
}

export function toDoTotals(l: ToDoLists): { cases: number; days: number } {
  const all = [...l.confirm, ...l.fresh, ...l.older, ...l.returned]
  return { cases: all.length, days: all.reduce((n, c) => n + c.days.length, 0) }
}

/** What a tick stands for: the exact days and versions, the block, and the reason one tap would file again. */
export function caseSignature(c: ToDoCase): string {
  return `${c.block}|${c.last?.id ?? ''}|${c.days.map((d) => `${d.id}.${d.version}`).join(',')}`
}

/** "1 guard" / "3 guards"; "cases" when one guard has two streaks among them, so the number never reads as people. */
export function countWords(cases: readonly { group: SevenDayGroup }[]): string {
  const noun = new Set(cases.map((c) => c.group.guard_id)).size < cases.length ? 'case' : 'guard'
  return `${cases.length} ${noun}${cases.length === 1 ? '' : 's'}`
}

/** Each distinct note a manager returned these days with, and the day numbers it stands on. */
export function returnNotes(days: readonly SevenDayDay[]): { id: string; note: string; numbers: number[] }[] {
  const out = new Map<string, { id: string; note: string; numbers: number[] }>()
  for (const d of days) {
    const dec = d.status === 'returned' ? d.current_decision : null
    if (!dec?.note) continue
    const hit = out.get(dec.id)
    if (hit) hit.numbers.push(d.day_number)
    else out.set(dec.id, { id: dec.id, note: dec.note, numbers: [d.day_number] })
  }
  return [...out.values()]
}
