// The blocks of the 7th-Day Duty to-do list. A case in the wrong block is one tap away from a wrong reason, or is never answered.
import { describe, expect, it } from 'vitest'
import type { SevenDayDay, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'
import { buildToDo, sameReason, toDoTotals, type ToDoLists } from '../model'

// Synthetic data only. Today is Wed Mar 10 2027; the streak started Mar 1, so day n is Mar n.
const TODAY = '2027-03-10'
const at = (date: number, hour = 1) => `2027-03-${String(date).padStart(2, '0')}T0${hour}:00:00+00:00`

function day(n: number, status: SevenDayStatus = 'pending_sa', over: Partial<SevenDayDay> = {}): SevenDayDay {
  return {
    id: `day-${n}`, work_date: `2027-03-${String(n).padStart(2, '0')}`, detachment_id: 'own', detachment_name: 'Site Alpha', client_kind: 'mcdonalds', shift: null,
    day_number: n, status, version: 1, pending_since: null, overdue: false, rejected: false, missing_since: null, current_submission: null, current_decision: null,
    links: [], ...over,
  }
}
/** A day with a reason; `id` groups the days filed together, `given` is when. */
function filed(n: number, id: string, given: number, status: SevenDayStatus = 'approved', over: Partial<SevenDayDay> = {}): SevenDayDay {
  return day(n, status, {
    current_submission: { id, reason_preset: 'no_reliever', reason_text: 'No reliever available', reliever_asked: true, submitted_by_login: 'sa', submitted_by_employee: null, on_behalf: false, created_at: at(given), submitted_by_name: null },
    ...over,
  })
}
const decided = (outcome: 'returned' | 'rejected', date: number) => ({
  current_decision: { id: `dec-${date}`, submission_id: 's', outcome, note: 'Name the reliever.', decided_by_login: 'mgr', decided_by_employee: null, created_at: at(date, 5), decided_by_name: null },
})
const group = (days: SevenDayDay[], name = 'Alpha', guard = 'g1'): SevenDayGroup => ({
  guard_id: guard, guard_full_name: name, guard_last_name: null, guard_first_name: null, guard_code: null, streak_start: '2027-03-01', streak_bounded: true,
  client_kind: 'mcdonalds', first_work_date: '2027-03-07', last_work_date: '2027-03-09', day_count: days.length, repeat_this_month: 1, days,
})
const OPTS = { today: TODAY, fileSites: ['own'] as string[] | null, saSites: null as string[] | null, detachmentId: '', overdueOnly: false }
const build = (days: SevenDayDay[], over: Partial<typeof OPTS> = {}) => buildToDo([group(days)], { ...OPTS, ...over })
/** Which block the one case landed in, with its day numbers. */
const where = (l: ToDoLists) => Object.entries(l).flatMap(([block, cases]) => cases.map((c) => `${block}:${c.days.map((d) => d.day_number).join(',')}`)).join(' ')

describe('whose days', () => {
  // Another SA's days counted or sent: the database refuses the whole case.
  it('lists only the days at the viewer\'s own sites of a streak over two SAs', () => {
    const days = [day(7), day(8, 'pending_sa', { detachment_id: 'other' }), day(9)]
    expect(where(build(days))).toBe('fresh:7,9')
    expect(where(build([day(8, 'pending_sa', { detachment_id: 'other' })]))).toBe('')
    expect(where(build(days, { fileSites: null }))).toBe('fresh:7,8,9')
  })

  // An admin filtering by SA would file another SA's days in that SA's name.
  it('narrows the days to the chosen SA and the chosen store', () => {
    const days = [day(7), day(8, 'pending_sa', { detachment_id: 'second' })]
    expect(where(build(days, { fileSites: null, saSites: ['second'] }))).toBe('fresh:8')
    expect(where(build(days, { fileSites: null, detachmentId: 'own' }))).toBe('fresh:7')
  })

  it('leaves out void days and streaks with nothing open', () => {
    expect(where(build([day(7, 'void'), day(8)]))).toBe('fresh:8')
    expect(where(build([filed(7, 's1', 8)]))).toBe('')
  })
})

describe('blocks', () => {
  // One tap would file the old reason unanswered again, or drop the answer given.
  it('offers "same reason" for a no-reliever case only when it was answered, and carries the answer', () => {
    const last = (reliever_asked: boolean | null) => {
      const d = filed(7, 's1', 8)
      return { ...d, current_submission: { ...d.current_submission!, reliever_asked } }
    }
    expect(where(build([last(null), day(9)]))).toBe('fresh:9')
    const l = build([last(false), day(9)])
    expect(where(l)).toBe('confirm:9')
    expect(l.confirm[0].last?.reliever_asked).toBe(false)
  })

  // A change from "asked" to "did not ask" read as the same reason would leave Send off.
  it('takes a different reliever answer as a different reason, and none as none', () => {
    const r = { reason_preset: 'no_reliever' as const, reason_text: 'No reliever available' }
    expect(sameReason({ ...r, reliever_asked: true }, { ...r, reliever_asked: false })).toBe(false)
    expect(sameReason({ ...r, reliever_asked: false }, { ...r, reliever_asked: null })).toBe(false)
    expect(sameReason(r, { ...r, reliever_asked: null })).toBe(true)
  })

  it('puts a case with a returned day under Returned, with its other open days', () => {
    expect(where(build([filed(7, 's1', 8, 'returned', decided('returned', 8)), day(9)]))).toBe('returned:7,9')
  })

  it('offers "same reason" for a day after the one that carries it', () => {
    const l = build([filed(7, 's1', 8), day(9)])
    expect(where(l)).toBe('confirm:9')
    expect(l.confirm[0].last?.id).toBe('s1')
  })

  // A guard who stopped is not "still on duty".
  it.each([[9, 'confirm:9'], [8, 'fresh:8']])('takes a last duty on March %i as %s', (n, block) => {
    expect(where(build([filed(7, 's1', 8), day(n)]))).toBe(block)
  })

  // Copied backwards, a later day's reason would explain a day before it happened.
  it('does not copy a reason onto an earlier day', () => {
    expect(where(build([day(7), filed(8, 's1', 9, 'for_approval'), day(9)]))).toBe('fresh:7,9')
  })

  // The manager said no: one tap must not send the same words again.
  it('does not offer a reason again after a rejection, until a newer one is given', () => {
    const rejected = filed(7, 's1', 8, 'rejected', decided('rejected', 9))
    expect(where(build([rejected, filed(8, 's2', 8), day(9)]))).toBe('fresh:9')
    expect(where(build([rejected, filed(8, 's3', 10), day(9)]))).toBe('confirm:9')
    // Also when the rejected day is at a store the filter leaves out.
    expect(where(build([filed(7, 's1', 8, 'rejected', { ...decided('rejected', 9), detachment_id: 'second' }), filed(8, 's2', 8), day(9)], { fileSites: null, detachmentId: 'own' }))).toBe('fresh:9')
  })

  // The SA would confirm words they never saw on their own sites, over a newer reason from another SA.
  it('does not offer a reason when the newest one was given at another SA\'s store', () => {
    const elsewhere = { detachment_id: 'other' }
    expect(where(build([filed(7, 's2', 9, 'approved', elsewhere), day(9)]))).toBe('fresh:9')
    expect(where(build([filed(7, 's1', 8), filed(8, 's2', 9, 'approved', elsewhere), day(9)]))).toBe('fresh:9')
  })

  // One reason covered two stores and the manager said no to the day the SA list leaves out: one tap would send the rejected words again.
  it('does not offer a reason turned down on one of its own days outside the listed stores', () => {
    const days = [filed(7, 's1', 8), filed(8, 's1', 8, 'rejected', { ...decided('rejected', 9), detachment_id: 'other' }), day(9)]
    expect(where(build(days, { fileSites: null, saSites: ['own'] }))).toBe('fresh:9')
    expect(where(build(days))).toBe('fresh:9')
  })

  // Just filed and not re-read: the newest reason is not the one on screen.
  it('does not offer a reason while a filed day\'s own cannot be read', () => {
    expect(where(build([filed(7, 's1', 8), day(8, 'for_approval'), day(9)]))).toBe('fresh:9')
  })

  // Day 7's waiting reason was changed, so it is now the newest filing: one tap would send its words over what day 8 says.
  it('does not offer the newest filing over another reason on a later day', () => {
    const changed = filed(7, 's3', 10, 'for_approval')
    const later = (reason_text: string) => {
      const d = filed(8, 's2', 8, 'for_approval')
      return { ...d, current_submission: { ...d.current_submission!, reason_text } }
    }
    expect(where(build([changed, later('The reliever called in sick.'), day(9)]))).toBe('fresh:9')
    expect(where(build([changed, later('No reliever available'), day(9)]))).toBe('confirm:9')
    // The later day stands at another SA's site: not listed, but its reason is still the case's latest.
    expect(where(build([changed, { ...later('The reliever called in sick.'), detachment_id: 'other' }, day(9)]))).toBe('fresh:9')
  })

  it('puts a case with an overdue day under Older', () => {
    expect(where(build([day(7, 'pending_sa', { overdue: true }), day(9)]))).toBe('older:7,9')
  })

  // "Overdue only" must not show a case whose overdue day is someone else's.
  it('keeps under "overdue only" the cases with a listed day overdue, whole', () => {
    expect(where(build([day(7, 'pending_sa', { overdue: true }), day(9)], { overdueOnly: true }))).toBe('older:7,9')
    expect(where(build([day(7, 'pending_sa', { overdue: true, detachment_id: 'other' }), day(9)], { overdueOnly: true }))).toBe('')
  })

  // The database takes 100 days a call: the page must know before it sends.
  it('marks a case of more than 100 open days', () => {
    const many = (n: number) => build(Array.from({ length: n }, (_, i) => day(9, 'pending_sa', { id: `d${i}` }))).fresh[0].tooMany
    expect([many(100), many(101)]).toEqual([false, true])
  })
})

describe('order and totals', () => {
  const open = (name: string, dates: number[], over: Partial<SevenDayDay> = {}) =>
    group(dates.map((n) => day(n, 'pending_sa', { id: `${name}-${n}`, ...over })), name, name)

  // The longest-waiting case must lead its block, and "To do N" must equal the rows shown.
  it('orders each block and totals the rows of all four', () => {
    const still = (name: string) => group([filed(7, `s-${name}`, 8), day(9)], name, name)
    const back = (name: string, n: number) => group([filed(n, `r-${name}`, 8, 'returned', decided('returned', 8))], name, name)
    const l = buildToDo([
      still('Zeta'), still('Beta'),
      open('Early', [8]), open('Late', [9]), open('Also', [9]),
      open('Newer', [8], { overdue: true }), open('Oldest', [7, 9], { overdue: true }),
      back('Second', 8), back('First', 7),
    ], OPTS)
    const names = Object.fromEntries(Object.entries(l).map(([k, v]) => [k, (v as ToDoLists['fresh']).map((c) => c.group.guard_id)]))
    expect(names).toEqual({ confirm: ['Beta', 'Zeta'], fresh: ['Also', 'Late', 'Early'], older: ['Oldest', 'Newer'], returned: ['First', 'Second'] })
    expect(toDoTotals(l)).toEqual({ cases: 9, days: 10 })
  })
})
