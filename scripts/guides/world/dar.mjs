// scripts/guides/world/dar.mjs
//
// Guide-world section "dar": the Daily Activity Reports the Daily Reports /
// DAR figures and the post-inspection attribution read.
//
//   - Harborview Exchange: a SUBMITTED DAR for every day from the start of the
//     current cut-off through yesterday (the 1st-day-of-cut-off case starts at
//     the previous cut-off instead, so the "last 14 days" list is never empty),
//     and TODAY's DAR started but not submitted.
//   - Lakeside Commerce Hub / Bayfront Logistics Park: a light version (guard
//     posts only, no commander — those two sites have no supervisor on the
//     roster) so the site picker, the home "Today's DAR" card and the history
//     list are populated whichever site is chosen. Lakeside has a draft today,
//     Bayfront has not started.
//   - The payroll context the DAR meta strip prints (Batch, Period, Cut-off):
//     all three sites are put on payroll batch 1 and a payroll period is
//     created for each cut-off the seeded days fall in — with the id and code
//     the other sections use (periodId/periodNo), and skipped when one already
//     covers the window, so the batch never has two periods over one date (the
//     page reads it with .maybeSingle()). Revert leaves the periods alone: they
//     are shared with the DMC / audit sections.
//
// Why the rows look the way they do:
//   * Rows are written the way performDarSubmit writes them (same columns,
//     status codes and 'submitted' / 'draft' values) and the upsert_dtr_from_dar
//     trigger is left to do its work: every submitted row with a guard writes
//     (or updates) that guard's dtr_entries row for the day with source 'dar'.
//     Hours are therefore never written directly (invariant #2). A section that
//     seeds dtr_entries for these guards and dates AFTER this one must upsert on
//     (guard_id, work_date).
//   * A real rota: every post has one regular guard, each regular has a weekly
//     day off (they differ, so ~3 posts a day need cover), and the cover comes
//     from a pool of relievers. The supervisory posts are held by the same
//     person every day (DAR_SUPERVISORY below); the guide supervisor holds the
//     Tower 1 supervisor post on the day shift, including today.
//   * Harborview's day shift has 20 rows and its night shift 11 — the IDOF
//     authorization — and Sunday has 19 day rows because P5 (loading bay) is
//     shut on Sundays (days_active), exactly as base.mjs sets it up.
//   * A few honest blemishes so the history is not a wall of green: one guard
//     on sick leave, one unmanned night post with its reason, one DAR filed
//     after the deadline with its late reason.
//   * Each DAR is signed by the guide supervisor the next morning, before the
//     deadline (deadline = last shift's end + dar_submit_deadline_minutes,
//     120): that is when the incoming day-shift supervisor files yesterday's.
//   * Today's draft has every supervisory post filled and most guard posts;
//     one day post and three night posts are still empty (no row at all, which
//     is how an unstarted card exists), handover notes are empty, and the
//     deadline is tomorrow morning so the banner reads a green countdown.
//
// Ids are deterministic from the DATE (not from "N days ago"), so re-seeding on
// a later day never moves a row to another date. darEntryId() is exported for
// sections that point at a DAR row (inspections).

import {
  DAR_DAYS, DETACHMENTS, GUIDE_SUPERVISOR, HARBORVIEW_POSTS, SUPERVISORS, addDays, cutoffOf, guardsAt, guideId,
} from '../guide-world.mjs'
import { arrivalOrderDate } from './roster.mjs'

// ── Who holds each supervisory post (read by the inspections section) ────────
// Same person on the same post every day; employee ids.
export const DAR_SUPERVISORY = {
  DS: {
    DC: SUPERVISORS[0].employeeId,         // Buenaventura
    T1S: GUIDE_SUPERVISOR.employeeId,      // the guide supervisor
    T2S: SUPERVISORS[2].employeeId,        // Quiambao
    RS: SUPERVISORS[3].employeeId,         // Nepomuceno
  },
  NS: {
    ADC: SUPERVISORS[1].employeeId,        // Lacsamana
    T1S: SUPERVISORS[4].employeeId,        // Malabanan
    RS: SUPERVISORS[5].employeeId,         // Resurreccion
  },
}

const SITE_ORDER = ['harborview', 'lakeside', 'bayfront']
// Post-code order per site, used to number the deterministic ids.
const SITE_CODES = {
  harborview: HARBORVIEW_POSTS.map((p) => p.code),
  lakeside: ['DC', 'P1', 'P2', 'P3', 'P4'],
  bayfront: ['P1', 'P2', 'P3'],
}
const ID_KIND = { harborview: 'd1a1', lakeside: 'd1a2', bayfront: 'd1a3' }
const ID_PREFIX = '61ded1a' // guideId prefix of every dar_entries row this section writes

const dayNumber = (d) => Math.round(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000)
const dow = (d) => new Date(`${d}T12:00:00Z`).getUTCDay() // 0 = Sunday

/** The fixed id of the DAR row for (site, date, post code, shift 'DS' | 'NS'). */
export function darEntryId(siteKey, date, postCode, shift) {
  const seq = SITE_CODES[siteKey].indexOf(postCode)
  if (seq < 0) throw new Error(`[guides] darEntryId: no post ${postCode} at ${siteKey}`)
  return guideId(ID_KIND[siteKey], dayNumber(date) * 1000 + seq * 2 + (shift === 'NS' ? 1 : 0))
}

/** Dates that carry a submitted DAR: the current cut-off's first day through yesterday. */
export function darHistoryDays(today) {
  const c = cutoffOf(today)
  const first = c.start === today ? cutoffOf(addDays(today, -1)).start : c.start
  const days = []
  for (let d = first; d < today; d = addDays(d, 1)) days.push(d)
  return days
}

// ── Small deterministic helpers ──────────────────────────────────────────────
function hash(s) {
  let h = 2166136261
  for (const ch of s) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) }
  return h >>> 0
}
const jitter = (key, lo, hi) => lo + (hash(key) % (hi - lo + 1))

/** `date` + minutes-from-midnight (may exceed 1440 or be negative) as a PHT instant. */
function pht(date, minutes) {
  const dayShift = Math.floor(minutes / 1440)
  const m = minutes - dayShift * 1440
  const hh = String(Math.floor(m / 60)).padStart(2, '0')
  const mm = String(m % 60).padStart(2, '0')
  return `${addDays(date, dayShift)}T${hh}:${mm}:00+08:00`
}
const toMinutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))

// ── The day's plan: which person is on which (post, shift) ───────────────────
// Returns [{ code, shift, guardId, status, unmannedReason? }]. `times` are added
// by the caller (they depend on the site's duty windows). `away(employeeId)` is true for a guard
// who may not be on this day's DAR (an assignment order in transit): that one slot goes to a reliever
// nobody else uses that day, so every other assignment stays as it would be without the order.
function rota({ date, posts, regulars, relievers, offDow, away }) {
  const d = dow(date)
  const dn = dayNumber(date)
  const rows = []
  let cover = 0
  for (const shift of ['DS', 'NS']) {
    for (const post of posts) {
      if (post.shift !== 'BOTH' && post.shift !== shift) continue
      if (post.days_active && !post.days_active.includes(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][d])) continue
      const regular = regulars[`${post.code}:${shift}`]
      if (!regular) continue
      const off = offDow(regular.index) === d
      rows.push({
        code: post.code, shift, status: 'present',
        guardId: off ? relievers[(dn + cover++) % relievers.length].employeeId : regular.person.employeeId,
        regularId: regular.person.employeeId,
      })
    }
  }
  const used = new Set(rows.map((r) => r.guardId))
  for (const r of rows) {
    if (!away(r.guardId)) continue
    const sub = relievers.find((p) => !used.has(p.employeeId) && !away(p.employeeId))
    if (!sub) throw new Error(`[guides] dar: no free reliever for ${r.code} ${r.shift} on ${date}`)
    r.guardId = sub.employeeId
    used.add(sub.employeeId)
  }
  return rows
}

function regularsFor(posts, people) {
  // Day-shift guard posts take the first people in post order, night-shift the next block.
  const map = {}
  let i = 0
  for (const shift of ['DS', 'NS']) {
    for (const p of posts) {
      if (p.shift !== 'BOTH' && p.shift !== shift) continue
      map[`${p.code}:${shift}`] = { person: people[i], index: i }
      i += 1
    }
  }
  return { map, used: i }
}

// ── Row construction ─────────────────────────────────────────────────────────
function buildSite({ siteKey, posts, today, hist, signer }) {
  const det = DETACHMENTS[siteKey]
  const isHarbor = siteKey === 'harborview'
  const people = guardsAt(siteKey)
  const guardPosts = posts.filter((p) => p.code !== 'DC' && p.code !== 'ADC' && !['T1S', 'T2S', 'RS'].includes(p.code))
  const { map: regulars, used } = regularsFor(guardPosts, people)
  const relievers = people.slice(used)
  const dsWin = det.ds.map(toMinutes)
  const nsWin = det.ns.map(toMinutes)
  const supervisory = isHarbor
    ? Object.entries(DAR_SUPERVISORY).flatMap(([shift, m]) => Object.entries(m).map(([code, guardId]) => ({ code, shift, guardId, status: 'present' })))
    : []
  const rows = []

  const planDay = (date) => {
    const guardRows = rota({
      date, posts: guardPosts, regulars, relievers,
      offDow: (index) => (index + (isHarbor ? 3 : 2)) % 7,
      away: (employeeId) => {
        const from = isHarbor ? arrivalOrderDate(employeeId, today) : null
        return from !== null && date >= from
      },
    })
    return [...supervisory, ...guardRows].filter((r) => {
      const post = posts.find((p) => p.code === r.code)
      return post && (post.shift === 'BOTH' || post.shift === r.shift)
    })
  }

  const timeFor = (date, r, filled) => {
    const key = `${siteKey}:${date}:${r.code}:${r.shift}`
    if (r.shift === 'DS') {
      return { time_in: pht(date, dsWin[0] + jitter(`${key}:in`, -9, 4)), time_out: filled ? pht(date, dsWin[1] + jitter(`${key}:out`, 0, 12)) : null }
    }
    // Night shift ends the next calendar morning: the window's end is "before" its start.
    return { time_in: pht(date, nsWin[0] + jitter(`${key}:in`, -9, 4)), time_out: filled ? pht(date, 1440 + nsWin[1] + jitter(`${key}:out`, 0, 12)) : null }
  }

  const postByCode = Object.fromEntries(posts.map((p) => [p.code, p]))
  const common = (date, r, post) => ({
    id: darEntryId(siteKey, date, r.code, r.shift),
    detachment_id: det.id,
    post_id: post.id,
    work_date: date,
    shift: r.shift,
    carried_from_yesterday: false,
    photo_urls: [],
    notes: null,
    updated_by_user_id: GUIDE_SUPERVISOR.userId,
  })

  // Submitted history.
  hist.forEach((date, i) => {
    const late = isHarbor && i === DAR_DAYS.late
    // Signed the next morning, a little after the last shift ends and before the
    // deadline (+120 min); the late day is filed at about 10:40 instead of 09:00.
    const signMinutes = late
      ? 1440 + 10 * 60 + jitter(`${date}:late`, 35, 55)
      : 1440 + (isHarbor ? 7 * 60 : siteKey === 'lakeside' ? 6 * 60 : 8 * 60) + jitter(`${siteKey}:${date}:sign`, 20, 50)
    const signedAt = pht(date, signMinutes)
    for (const r of planDay(date)) {
      const post = postByCode[r.code]
      let row = { guard_id: r.guardId, status_code: 'present', unmanned_reason: null, ...timeFor(date, r, true) }
      // One guard on sick leave: the regular, no times, no hours.
      if (isHarbor && i === DAR_DAYS.sick && r.code === 'P7' && r.shift === 'DS') {
        row = { guard_id: r.regularId, status_code: 'SL', unmanned_reason: null, time_in: null, time_out: null }
      }
      // One night post nobody could man, with the reason the app insists on.
      if (isHarbor && i === DAR_DAYS.unmanned && r.code === 'P10' && r.shift === 'NS') {
        row = { guard_id: null, status_code: 'present', unmanned_reason: 'Relief guard did not report; the roving guard checked the area every hour.', time_in: null, time_out: null }
      }
      rows.push({
        ...common(date, r, post),
        ...row,
        signed_by_supervisor_id: signer,
        signed_at: signedAt,
        draft_or_submitted: 'submitted',
        post_name_at_submit: post.post_name,
        is_late: late,
        late_reason: late ? 'The detachment office connection was down until mid-morning; filed as soon as it returned.' : null,
        created_at: pht(date, dsWin[0] - 20),
        updated_at: signedAt,
      })
    }
  })

  // Today: started, not submitted.
  const draftToday = planDay(today).filter((r) => {
    if (isHarbor) {
      // Still to be filled in: one day post and three of the night posts.
      if (r.shift === 'DS' && r.code === 'P16') return false
      if (r.shift === 'NS' && ['P9', 'P10', 'P12'].includes(r.code)) return false
      return true
    }
    // Lakeside has only started its day shift; Bayfront has not started.
    return siteKey === 'lakeside' && r.shift === 'DS'
  })
  for (const r of draftToday) {
    const post = postByCode[r.code]
    // Day shift: the in-time is what the supervisor keyed on arrival; night
    // shift is the planned roster (no times yet — the card pre-fills the schedule).
    const t = r.shift === 'DS' ? timeFor(today, r, false) : { time_in: null, time_out: null }
    rows.push({
      ...common(today, r, post),
      guard_id: r.guardId,
      status_code: 'present',
      unmanned_reason: null,
      ...t,
      signed_by_supervisor_id: null,
      signed_at: null,
      draft_or_submitted: 'draft',
      post_name_at_submit: null,
      is_late: false,
      late_reason: null,
      created_at: pht(today, dsWin[0] - 25),
      updated_at: pht(today, dsWin[0] + 20),
    })
  }
  return rows
}

function handoverRows(today) {
  const days = darHistoryDays(today).slice(-2)
  const notes = [
    ['DS', 'Loading bay dock gate sensor rechecked and working. Tower 2 lobby floor polishing tonight from 22:00; the night roving guard to coordinate with the cleaners.', GUIDE_SUPERVISOR.employeeId],
    ['NS', 'Quiet night. One delivery truck waited at the vehicle entrance until 01:30 for the tenant to confirm; logged in the vehicle logbook. Basement 3 light on the east wall is out, reported to the building engineer.', SUPERVISORS[4].employeeId],
  ]
  return days.flatMap((date) => notes.map(([shift, text, supervisorId]) => ({
    id: guideId('d1b0', dayNumber(date) * 10 + (shift === 'NS' ? 1 : 0)),
    detachment_id: DETACHMENTS.harborview.id,
    work_date: date,
    shift,
    notes: text,
    supervisor_id: supervisorId,
  })))
}

async function upsertChunks(run, label, sb, table, rows, onConflict = 'id') {
  for (let i = 0; i < rows.length; i += 400) {
    await run(`${label} ${i / 400 + 1}`, sb.from(table).upsert(rows.slice(i, i + 400), { onConflict }))
  }
}

// A payroll period's number in its year (Oct 1-15 = 19th half-month) and the id/code the rest of the
// guide world uses for it (kind a1c0, code '<number><yy>'), so whichever section seeds first, the
// other's upsert by id lands on the same row instead of a second period over the same dates.
const periodNo = (c) => (+c.start.slice(5, 7) - 1) * 2 + (c.start.endsWith('-01') ? 1 : 2)
const periodId = (c) => guideId('a1c0', +c.start.slice(0, 4) * 100 + periodNo(c))
const cutoffsOf = (days) => [...new Map(days.map((d) => { const c = cutoffOf(d); return [c.start, c] })).values()]

const SITE_IDS = () => SITE_ORDER.map((k) => DETACHMENTS[k].id)

export async function seed({ sb, run, today }) {
  // Posts per site, from the database (base.mjs owns them; ids are not exported).
  const { data: postRows, error: postErr } = await sb.from('detachment_posts')
    .select('id, detachment_id, post_code, post_name, display_order, shift_filter, days_active')
    .in('detachment_id', SITE_IDS()).order('display_order')
  if (postErr) throw new Error(`[guides] dar: read posts: ${postErr.message}`)
  const postsOf = (siteKey) => (postRows ?? [])
    .filter((p) => p.detachment_id === DETACHMENTS[siteKey].id)
    .map((p) => ({ id: p.id, code: p.post_code, post_name: p.post_name, shift: p.shift_filter, days_active: p.days_active }))
  for (const k of SITE_ORDER) if (postsOf(k).length === 0) throw new Error(`[guides] dar: no posts for ${k} — seed base first`)

  const hist = darHistoryDays(today)

  // ── Payroll context ────────────────────────────────────────────────────────
  const { data: batch, error: batchErr } = await sb.from('payroll_batches').select('id').eq('batch_number', 1).maybeSingle()
  if (batchErr || !batch) throw new Error('[guides] dar: payroll batch 1 is missing')
  for (const c of cutoffsOf([...hist, today])) {
    // Any period already over this window (another section's) is reused: two over one date breaks the page's .maybeSingle().
    const { data: existing, error } = await sb.from('payroll_periods').select('id').eq('batch_id', batch.id).lte('start_date', c.start).gte('end_date', c.start).limit(1)
    if (error) throw new Error(`[guides] dar: read payroll period: ${error.message}`)
    if (existing.length > 0) continue
    await run('payroll_periods', sb.from('payroll_periods').insert({
      id: periodId(c),
      period_code: `${String(periodNo(c)).padStart(2, '0')}${c.start.slice(2, 4)}`,
      start_date: c.start,
      end_date: c.end,
      batch_id: batch.id,
      status: 'open',
      dmc_submission_date: addDays(c.end, 1),
      payroll_release_date: addDays(c.end, 4),
    }))
  }
  await run('detachments', sb.from('detachments').update({ batch_id: batch.id, dar_submit_deadline_minutes: 120 }).in('id', SITE_IDS()))

  // ── DARs ───────────────────────────────────────────────────────────────────
  const rows = SITE_ORDER.flatMap((siteKey) => buildSite({
    siteKey, posts: postsOf(siteKey), today, hist, signer: GUIDE_SUPERVISOR.employeeId,
  }))
  await upsertChunks(run, 'dar_entries', sb, 'dar_entries', rows)
  await upsertChunks(run, 'dar_handover_notes', sb, 'dar_handover_notes', handoverRows(today))
}

export async function revert({ sb, run, today }) {
  // dar_entries: this section's ids only (other sections may add rows of their own).
  const ids = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('dar_entries').select('id')
      .in('detachment_id', SITE_IDS())
      .gte('work_date', addDays(today, -400)).lte('work_date', addDays(today, 30))
      .order('id').range(from, from + 999)
    if (error) throw new Error(`[guides] dar: list entries: ${error.message}`)
    ids.push(...data.map((r) => r.id).filter((id) => id.startsWith(ID_PREFIX)))
    if (data.length < 1000) break
  }
  for (let i = 0; i < ids.length; i += 50) {
    await run('dar_entries', sb.from('dar_entries').delete().in('id', ids.slice(i, i + 50)))
  }

  const noteIds = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('dar_handover_notes').select('id')
      .eq('detachment_id', DETACHMENTS.harborview.id).order('id').range(from, from + 999)
    if (error) throw new Error(`[guides] dar: list handover notes: ${error.message}`)
    noteIds.push(...data.map((r) => r.id).filter((id) => id.startsWith('61ded1b0')))
    if (data.length < 1000) break
  }
  for (let i = 0; i < noteIds.length; i += 50) {
    await run('dar_handover_notes', sb.from('dar_handover_notes').delete().in('id', noteIds.slice(i, i + 50)))
  }

  // Payroll context: put the sites back on no batch. The payroll periods are batch-level
  // reference rows the DMC/audit sections share (same id and code on purpose), so they are
  // left for those sections' reverts: deleting one here could pull a row from under them.
  await run('detachments', sb.from('detachments').update({ batch_id: null }).in('id', SITE_IDS()))
}
