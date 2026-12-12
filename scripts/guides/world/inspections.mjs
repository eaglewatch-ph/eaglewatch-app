// scripts/guides/world/inspections.mjs
//
// Guide-world section "inspections": Post Inspections at Harborview Exchange —
// the settings the admin guide describes and the filings the compliance
// matrix, the findings worklist, the two sample PDFs and the supervisors'
// Inspections pages are built from.
//
// WHAT IT SEEDS (Harborview Exchange only; the other two sites stay "not set up")
//   • Configuration: inspections enabled, compliance target 90%, finding
//     detectors 200 m / 5 checks within 20 min / within 45 min of shift end
//     (the app's defaults, written out so the settings page shows them).
//   • Three quadrants (Tower 1 / Tower 2 / Retail, colours from the DAR
//     palette) with every guard post assigned to one by HARBORVIEW_POSTS[].quadrant,
//     and detachment_posts.area_id pointed at the same quadrant so the DAR page
//     groups its post cards by area.
//   • A published form — the app's own starter form (lib/post-inspections/
//     default-template.ts), same sections and flag rules.
//   • Assignments: day shift DC (1 round, all areas), T1S (4 rounds, Tower 1),
//     T2S (4, Tower 2), RS (4, Retail); night shift ADC (1, all), T1S (4,
//     Tower 1), RS (4, Retail). Round windows 06–09 / 09–12 / 12–15 / 15–18
//     and 18–21 / 21–00 / 00–03 / 03–06. required_checks_per_shift is the
//     app's own suggestion (covered posts × rounds), so Tower 1 needs 6 × 4 = 24.
//   • Filings for every day of the current cut-off up to now, by the supervisor
//     the day's DAR names on the supervisory post, each with a guard on post
//     (the DAR's guard), GPS within a few metres of the site, the synthetic
//     lobby photo (world/dmc.mjs) and answers to every question.
//   • Findings: derived with the same rules as lib/post-inspections/findings.ts
//     (flagged answers, distance, bunched end-of-shift filing) and stored with
//     the same dedupe_key, so the app's "Re-scan findings" finds nothing new.
//     Most are open; the older ones include reviewed and resolved.
//   • An auth account (profile only; no employee link) for each of the six
//     Harborview supervisors, because inspection_submissions.submitted_by is an
//     auth user and the drawer prints "Filed by <profile name>". The guide
//     supervisor files as himself.
//
// WHY THE NUMBERS ARE WHAT THEY ARE
//   The compliance RPC counts every non-voided filing on an assignment's covered
//   posts, whoever filed it, so the DC and ADC rows (which cover everything)
//   always read as over-filed (for example 58/16) — the same shape production
//   shows. Area-days are therefore planned per area: most land at 88–100%, a
//   few at 60–84%, two below 60%, one at zero (Retail, day shift), one over
//   (Tower 1 26/24, Retail night 5/4), counted back from today so a capture on any
//   date has the same story. Today is cut short at the current time: the day
//   shift is partly filed and the night shift has not started. Today's DAR is
//   a draft, so today's cells are the "Unattributed" bucket by design.
//   Filings are spread evenly through each round window, so the "bunched near
//   shift end" detector fires only on the one planned day (Tower 2, day shift,
//   seven days back). One filing is ~350 m from site (the distance
//   finding), a handful carry late turnover (> 15 min, warning) and a few an
//   incomplete radio / firearm / metal detector (serious).
//   filed_at is stamped by a trigger at insert, so it is corrected with an
//   update afterwards (the only way to place history in the past).
//
// Fixed ids (guideId kinds): e1c0 config · e1a0 template · e1b0 version ·
// e1d0 question · e1e0 question key · e1f0 round window · e1a1 assignment ·
// e1a2 supervisor account · e1b1 submission · e1b2 finding. Quadrants use
// QUADRANTS from ../guide-world.mjs. Submission ids come from the DATE, the shift,
// the post, the round and a duplicate counter, never from "N days ago".

import {
  DETACHMENTS, GUARDS, GUIDE_ADMIN, GUIDE_SUPERVISOR, HARBORVIEW_POSTS, INSPECTIONS_DAYS, INSPECTIONS_FILED, QUADRANTS, SUPERVISORS,
  addDays, guideId,
} from '../guide-world.mjs'
import { DAR_SUPERVISORY, darHistoryDays } from './dar.mjs'
import { ensurePhoto } from './dmc.mjs'

const DET = DETACHMENTS.harborview
const SUB_PREFIX = '61dee1b1'
const ACCOUNT_KIND = 'e1a2'

// ── The form: lib/post-inspections/default-template.ts, transcribed ─────────
const cina = (label) => ({ section: 'Equipment turnover', label, type: 'checklist_cina', options: [], required: true, flag: { when: 'equals', value: 'incomplete', severity: 'serious' } })
const QUESTIONS = [
  { section: 'Basic information', label: 'Photo of guard and post', type: 'photo', options: [], required: true, flag: null },
  { section: 'Post turnover', label: 'Time in', type: 'time', options: [], required: true, flag: null },
  { section: 'Post turnover', label: 'Time out', type: 'time', options: [], required: false, flag: null },
  { section: 'Post turnover', label: 'Minutes late', type: 'number', options: [], required: true, flag: { when: 'gt', value: 15, severity: 'warning' } },
  cina('Radio status'),
  cina('Firearm'),
  cina('Stop and Go sign'),
  cina('Metal detector'),
  cina('Manual clicker'),
  cina('Podium'),
  cina('Tire clamp'),
  { section: 'Breaktime', label: 'Breaktime taken', type: 'choice', options: ['Less than 30 mins', 'More than 30 mins', 'NO BREAKTIME'], required: true, flag: null },
  { section: 'Breaktime', label: 'With reliever?', type: 'yes_no', options: [], required: true, flag: null },
  { section: 'Comments', label: 'Additional comments / observations', type: 'long_text', options: [], required: false, flag: null },
].map((q, i) => ({ ...q, id: guideId('e1d0', i + 1), key: guideId('e1e0', i + 1), sort_order: (i + 1) * 10 }))
const Q = Object.fromEntries(QUESTIONS.map((q) => [q.label, q]))
const CINA_LABELS = QUESTIONS.filter((q) => q.type === 'checklist_cina').map((q) => q.label)

const TEMPLATE_ID = guideId('e1a0', 1)
const VERSION_ID = guideId('e1b0', 1)
const CONFIG_ID = guideId('e1c0', 1)

// ── Windows and assignments ─────────────────────────────────────────────────
// Minutes from the shift day's midnight (night rounds 3 and 4 fall after midnight).
const WINDOWS = {
  DS: [[360, 540], [540, 720], [720, 900], [900, 1080]],
  NS: [[1080, 1260], [1260, 1440], [1440, 1620], [1620, 1800]],
}
const hhmm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`

const postBy = Object.fromEntries(HARBORVIEW_POSTS.map((p) => [p.code, p]))
const quadrantBy = Object.fromEntries(QUADRANTS.map((q) => [q.name, q]))
const shiftOk = (p, shift) => p.shift === 'BOTH' || p.shift === shift
const guardPosts = HARBORVIEW_POSTS.filter((p) => p.quadrant)
const postsOf = (quadrant, shift) => guardPosts.filter((p) => (quadrant === null || p.quadrant === quadrant) && shiftOk(p, shift))

// `n` is the assignment's number in its id; `files` = the quadrant whose posts it files in the plan below.
const ASSIGNMENTS = [
  { n: 1, shift: 'DS', sup: 'DC', quadrant: null, rounds: 1 },
  { n: 2, shift: 'DS', sup: 'T1S', quadrant: 'Tower 1', rounds: 4 },
  { n: 3, shift: 'DS', sup: 'T2S', quadrant: 'Tower 2', rounds: 4 },
  { n: 4, shift: 'DS', sup: 'RS', quadrant: 'Retail', rounds: 4 },
  { n: 5, shift: 'NS', sup: 'ADC', quadrant: null, rounds: 1 },
  { n: 6, shift: 'NS', sup: 'T1S', quadrant: 'Tower 1', rounds: 4 },
  { n: 7, shift: 'NS', sup: 'RS', quadrant: 'Retail', rounds: 4 },
].map((a) => ({
  ...a,
  id: guideId('e1a1', a.n),
  required: postsOf(a.quadrant, a.shift).length * a.rounds,
}))
/** Assignment ids by "<shift>:<supervisory post code>", for the capture scripts. */
export const ASSIGNMENT_IDS = Object.fromEntries(ASSIGNMENTS.map((a) => [`${a.shift}:${a.sup}`, a.id]))

// ── Small deterministic helpers ──────────────────────────────────────────────
function hash(s) {
  let h = 2166136261
  for (const ch of s) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) }
  return h >>> 0
}
const jitter = (key, lo, hi) => lo + (hash(key) % (hi - lo + 1))
const dayNumber = (d) => Math.round(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000)
const daysBetween = (a, b) => dayNumber(b) - dayNumber(a)

function pht(date, minutes) {
  const shiftDays = Math.floor(minutes / 1440)
  const m = minutes - shiftDays * 1440
  return `${addDays(date, shiftDays)}T${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00+08:00`
}

function haversineM(lat1, lon1, lat2, lon2) {
  const rad = (d) => (d * Math.PI) / 180
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2
  return Math.round(2 * 6371 * Math.asin(Math.sqrt(a)) * 1000)
}

/** The submission id for (date, shift, post, round, dup). */
export function submissionId(date, shift, postCode, round, dup = 0) {
  const seq = HARBORVIEW_POSTS.findIndex((p) => p.code === postCode)
  return guideId('e1b1', dayNumber(date) * 2000 + (shift === 'NS' ? 1000 : 0) + (seq * 5 + round) * 3 + dup)
}

// ── The story, counted back from today ──────────────────────────────────────
// Filed count for an area-day (k days before today); the default is 88–100%. The day offsets are owned by
// guide-world.mjs (INSPECTIONS_DAYS, INSPECTIONS_FILED: STORY_LOOKBACK is computed from them).
const FILED_OVERRIDE = INSPECTIONS_FILED
const BUNCH = { key: 'DS:T2S', k: INSPECTIONS_DAYS.bunch } // Quiambao files five round-4 checks within 15 min of 18:00
const BUNCH_TIMES = [16 * 60 + 48, 17 * 60 + 20, 17 * 60 + 24, 17 * 60 + 28, 17 * 60 + 31, 17 * 60 + 35]
const FAR = { key: 'DS:T2S', k: INSPECTIONS_DAYS.far, round: 2, idx: 1 } // ~350 m from the site
// Today's day shift: one Tower 1 round-3 check was missed, so a dot stays hollow.
const TODAY_SKIP = new Set(['DS:T1S:3:5'])
const SHOWCASE = { key: 'DS:T1S', k: INSPECTIONS_DAYS.showcase, round: 2, code: 'P2' } // the drawer figure: late + metal detector incomplete
const CELL_LIST = { key: 'DS:T2S', k: INSPECTIONS_DAYS.cellList } // the cell-list figure (10 filings + 1 voided)

/** Filed count for an area-day: a story override, else 88–100% of what the day's open posts allow. */
function filedTarget(areaKey, k, required, slots) {
  const o = FILED_OVERRIDE[`${areaKey}:${k}`]
  if (o !== undefined) return o
  if (required <= 4) return Math.min(slots, required)
  return Math.min(slots, required - [0, 0, 1, 2][hash(`${areaKey}:${k}:f`) % 4])
}

/** What the story says about the showcase rows, for the capture scripts. */
export function storyFor(today) {
  return {
    showcaseSubmissionId: submissionId(addDays(today, -SHOWCASE.k), 'DS', SHOWCASE.code, SHOWCASE.round),
    cellListDay: addDays(today, -CELL_LIST.k),
    bunchDay: addDays(today, -BUNCH.k),
    farDay: addDays(today, -FAR.k),
  }
}

// ── The plan: one row per filing ────────────────────────────────────────────
// Area filers: DS T1S/T2S/RS and NS T1S/RS file their quadrant's posts every round;
// the night ADC files the three Tower 2 night posts once (nobody else covers them).
function planFilings(today, nowMs, history) {
  const days = [...history, today]
  const out = []
  const areas = [
    { key: 'DS:T1S', shift: 'DS', sup: 'T1S', posts: postsOf('Tower 1', 'DS'), rounds: 4 },
    { key: 'DS:T2S', shift: 'DS', sup: 'T2S', posts: postsOf('Tower 2', 'DS'), rounds: 4 },
    { key: 'DS:RS', shift: 'DS', sup: 'RS', posts: postsOf('Retail', 'DS'), rounds: 4 },
    { key: 'NS:T1S', shift: 'NS', sup: 'T1S', posts: postsOf('Tower 1', 'NS'), rounds: 4 },
    { key: 'NS:RS', shift: 'NS', sup: 'RS', posts: postsOf('Retail', 'NS'), rounds: 4 },
    { key: 'NS:ADC', shift: 'NS', sup: 'ADC', posts: postsOf('Tower 2', 'NS'), rounds: 1, firstRound: 2 },
  ]
  for (const date of days) {
    const k = daysBetween(date, today)
    for (const a of areas) {
      // The loading bay (P5) is shut on Sundays: no DAR row, so no check; the area still needs its full count.
      const sunday = new Date(`${date}T12:00:00Z`).getUTCDay() === 0
      const posts = a.posts.filter((p) => !(sunday && p.code === 'P5'))
      const n = posts.length
      const slots = n * a.rounds
      const required = a.posts.length * a.rounds
      const target = a.key === 'NS:ADC' ? slots : (k === 0 ? slots : filedTarget(a.key, k, required, slots))
      const windows = WINDOWS[a.shift]
      const add = (round, idx, dup) => {
        const [ws, we] = windows[round - 1]
        const len = we - ws
        let m = ws + 10 + Math.floor((idx * (len - 35)) / n) + jitter(`${date}:${a.key}:${round}:${idx}`, 0, 5)
        if (a.key === BUNCH.key && k === BUNCH.k && round === 4) m = BUNCH_TIMES[idx]
        if (dup) m += 9
        out.push({
          date, shift: a.shift, areaKey: a.key, sup: a.sup, post: posts[idx], round, dup,
          minutes: m, k,
          voided: dup === 1 && a.key === CELL_LIST.key && k === CELL_LIST.k && round === 1 && idx === 0,
        })
      }
      if (a.key === 'NS:ADC') {
        for (let idx = 0; idx < n; idx++) add(2, idx, 0)
        continue
      }
      for (let s = 0; s < Math.min(target, slots); s++) {
        const round = Math.floor(s / n) + 1
        const idx = s % n
        if (k === 0 && TODAY_SKIP.has(`${a.key}:${round}:${idx}`)) continue
        add(round, idx, 0)
      }
      // Over-filing: repeat checks on the first posts (a second pass), counted but not "voided".
      for (let s = 0; s < target - slots; s++) add(1 + Math.floor(s / n), s % n, 1)
      // The voided duplicate in the cell-list cell (a check filed on the wrong post, voided).
      if (a.key === CELL_LIST.key && k === CELL_LIST.k) add(1, 0, 1)
    }
  }
  // Today is cut short at the current time; the rest of the day has not happened yet.
  return out
    .map((f) => ({ ...f, filedAt: new Date(pht(f.date, f.minutes)).toISOString() }))
    .filter((f) => Date.parse(f.filedAt) <= nowMs - 3 * 60_000)
}

// ── Row construction ─────────────────────────────────────────────────────────
function supervisorUserId(employeeId, accounts) {
  return employeeId === GUIDE_SUPERVISOR.employeeId ? GUIDE_SUPERVISOR.userId : accounts.get(employeeId)
}

function buildRows({ filings, darByKey, nameById, accounts, photoUrl }) {
  const subs = []
  const answers = []
  for (const f of filings) {
    const id = submissionId(f.date, f.shift, f.post.code, f.round, f.dup)
    const dar = darByKey.get(`${f.post.id}|${f.date}|${f.shift}`)
    const guardId = dar && dar.status_code === 'present' && dar.guard_id ? dar.guard_id : null
    const supEmployee = DAR_SUPERVISORY[f.shift][f.sup]
    const far = f.areaKey === FAR.key && f.k === FAR.k && f.round === FAR.round && f.post === postsOf('Tower 2', 'DS')[FAR.idx] && f.dup === 0
    const jlat = (jitter(`${id}:lat`, -4, 4)) / 100000
    const jlon = (jitter(`${id}:lon`, -4, 4)) / 100000
    const latitude = DET.latitude + jlat + (far ? 0.00315 : 0)
    const longitude = DET.longitude + jlon
    const quadrant = quadrantBy[f.post.quadrant]
    const row = {
      id,
      detachment_id: DET.id,
      post_id: f.post.id,
      post_name_snapshot: f.post.name,
      quadrant_id: quadrant.id,
      shift: f.shift,
      round_no: f.round,
      inspection_date: f.date,
      template_version_id: VERSION_ID,
      submitted_by: supervisorUserId(supEmployee, accounts),
      submitted_by_employee_id: supEmployee,
      guard_id: guardId,
      guard_name_snapshot: guardId ? nameById.get(guardId) ?? null : null,
      dar_entry_id: dar?.id ?? null,
      latitude,
      longitude,
      accuracy_m: jitter(`${id}:acc`, 6, 18),
      distance_m: haversineM(latitude, longitude, DET.latitude, DET.longitude),
      status: 'submitted',
      created_at: f.filedAt,
      filedAt: f.filedAt,
    }
    if (f.voided) {
      row.voided_at = new Date(Date.parse(f.filedAt) + 25 * 60_000).toISOString()
      row.voided_by = GUIDE_ADMIN.userId
      row.void_reason = 'Filed on the wrong post; the round was re-filed on the right one.'
    }
    subs.push(row)

    // Answers. Mostly clean; a few late turnovers and incomplete equipment.
    const showcase = f.areaKey === SHOWCASE.key && f.k === SHOWCASE.k && f.round === SHOWCASE.round && f.post.code === SHOWCASE.code && f.dup === 0
    const late = showcase ? 22 : hash(`${id}:late`) % 90 === 7 ? 16 + (hash(`${id}:late2`) % 25) : hash(`${id}:l0`) % 6
    const broken = showcase ? 'Metal detector' : hash(`${id}:eq`) % 130 === 3 ? ['Radio status', 'Firearm', 'Metal detector'][hash(`${id}:eqq`) % 3] : null
    const inTime = (f.shift === 'DS' ? 7 * 60 : 19 * 60) + jitter(`${id}:in`, -3, 4)
    const a = (q, extra) => ({
      submission_id: id, question_id: q.id, question_key: q.key,
      value_text: null, value_number: null, value_time: null, value_choice: null, photo_url: null,
      flagged: false, flag_severity: null, ...extra,
    })
    answers.push(a(Q['Photo of guard and post'], { photo_url: `${photoUrl}?s=${id.slice(-6)}` }))
    answers.push(a(Q['Time in'], { value_time: hhmm(inTime) }))
    answers.push(a(Q['Minutes late'], { value_number: late, flagged: late > 15, flag_severity: late > 15 ? 'warning' : null }))
    for (const label of CINA_LABELS) {
      const incomplete = label === broken
      const na = !incomplete && (label === 'Tire clamp' || label === 'Stop and Go sign') && hash(`${id}:${label}`) % 3 === 0
      answers.push(a(Q[label], { value_choice: incomplete ? 'incomplete' : na ? 'na' : 'complete', flagged: incomplete, flag_severity: incomplete ? 'serious' : null }))
    }
    answers.push(a(Q['Breaktime taken'], { value_choice: ['Less than 30 mins', 'More than 30 mins', 'More than 30 mins'][hash(`${id}:bt`) % 3] }))
    answers.push(a(Q['With reliever?'], { value_choice: hash(`${id}:rl`) % 4 === 0 ? 'no' : 'yes' }))
    const comments = [
      'Post log up to date; guard briefed on the visitor pass procedure.',
      'Guard alert and in complete uniform. Logbook entries checked and countersigned.',
      'Area clean and clear; no unusual activity during the round.',
    ]
    if (showcase) answers.push(a(Q['Additional comments / observations'], { value_text: 'Metal detector battery low; a charged spare was swapped in and tested before I left the post.' }))
    else if (hash(`${id}:cm`) % 8 === 0) answers.push(a(Q['Additional comments / observations'], { value_text: comments[hash(`${id}:cmt`) % 3] }))
  }
  return { subs, answers }
}

/** Findings derived with lib/post-inspections/findings.ts's rules and dedupe keys. */
function deriveFindings({ subs, answers, today, nowMs }) {
  const subById = new Map(subs.map((s) => [s.id, s]))
  const live = subs.filter((s) => !s.voided_at)
  const found = []
  const display = (x) => x.value_choice ?? x.value_text ?? (x.value_number !== null ? String(x.value_number) : (x.value_time ?? '—'))
  const qById = new Map(QUESTIONS.map((q) => [q.id, q]))
  for (const x of answers) {
    if (!x.flagged || subById.get(x.submission_id).voided_at) continue
    const q = qById.get(x.question_id)
    found.push({
      dedupe_key: `flag:${x.submission_id}:${x.question_id}`, submission_id: x.submission_id,
      kind: q.type === 'checklist_cina' ? 'equipment' : 'custom', severity: x.flag_severity,
      title: `${q.label}: ${display(x)}`, details: { question_key: x.question_key, section: q.section, value: display(x) },
    })
  }
  for (const s of live) {
    if (s.distance_m > 200) {
      found.push({
        dedupe_key: `distance:${s.id}`, submission_id: s.id, kind: 'distance', severity: 'warning',
        title: `Filed ${Math.round(s.distance_m)} m from site (over 200 m)`, details: { distance_m: Math.round(s.distance_m), threshold_m: 200 },
      })
    }
  }
  // Bunching: one filer × shift × effective day, over covered posts, as deriveBackfillFinding does.
  const norm = (ms, shift) => {
    const m = Math.floor((ms + 8 * 3600_000) / 60_000) % 1440
    return shift === 'NS' ? (m + 1440 - 720) % 1440 : m
  }
  const groups = new Map()
  for (const s of live) {
    const key = `${s.submitted_by}|${s.shift}|${s.inspection_date}`
    groups.set(key, [...(groups.get(key) ?? []), s])
  }
  for (const group of groups.values()) {
    const shift = group[0].shift
    const items = group.map((s) => ({ s, min: norm(Date.parse(s.filedAt), shift) })).sort((a, b) => a.min - b.min)
    for (let i = 0; i + 4 < items.length; i++) {
      const j = i + 4
      const span = items[j].min - items[i].min
      if (span > 20 || 1080 - items[j].min > 45 || items[j].min - 1080 > 45) continue
      const last = items[j].s
      found.push({
        dedupe_key: `backfill:${last.detachment_id}:${last.submitted_by}:${shift}:${last.inspection_date}`,
        submission_id: last.id, kind: 'pattern', severity: 'warning',
        title: `5+ checks bunched within ${span} min near shift end`, details: { count: 5, span_min: span, shift },
      })
      break
    }
  }
  // Order, then statuses: everything from the last week stays open; older ones are mixed.
  found.sort((x, y) => Date.parse(subById.get(x.submission_id).filedAt) - Date.parse(subById.get(y.submission_id).filedAt) || (x.dedupe_key < y.dedupe_key ? -1 : 1))
  return found.map((f, i) => {
    const sub = subById.get(f.submission_id)
    const created = new Date(Date.parse(sub.filedAt) + 20_000).toISOString()
    const recent = daysBetween(sub.inspection_date, today) <= 7
    const roll = hash(f.dedupe_key) % 100
    const status = recent ? 'open' : roll < 30 ? 'reviewed' : roll < 48 ? 'resolved' : 'open'
    const row = {
      id: guideId('e1b2', i + 1), detachment_id: DET.id, submission_id: f.submission_id, kind: f.kind, severity: f.severity,
      title: f.title, details: f.details, status, dedupe_key: f.dedupe_key, created_at: created, updated_at: created,
    }
    const when = new Date(Math.min(nowMs - 60_000, Date.parse(created) + (6 + (hash(f.dedupe_key) % 20)) * 3600_000)).toISOString()
    if (status === 'reviewed') { row.reviewed_by = GUIDE_ADMIN.userId; row.reviewed_at = when }
    if (status === 'resolved') {
      row.reviewed_by = GUIDE_ADMIN.userId; row.reviewed_at = when
      row.resolved_by = GUIDE_ADMIN.userId; row.resolved_at = when
      row.resolution_note = f.kind === 'equipment' ? 'Equipment replaced and re-checked at the next round.' : 'Discussed with the supervisor; no further action.'
    }
    return row
  })
}

async function ensureAccounts({ sb, run, password }) {
  const accounts = new Map()
  for (let i = 0; i < SUPERVISORS.length; i++) {
    const p = SUPERVISORS[i]
    const uid = guideId(ACCOUNT_KIND, 10 + i)
    const email = `inspector-${p.guardCode}+synthetic@eaglewatch.test`
    const { data: existing } = await sb.auth.admin.getUserById(uid)
    if (!existing?.user) {
      const { error } = await sb.auth.admin.createUser({ id: uid, email, password, email_confirm: true })
      if (error) throw new Error(`[guides] create supervisor account ${p.guardCode}: ${error.message}`)
    }
    await run('supervisor profile', sb.from('profiles').upsert({
      id: uid, email, full_name: `${p.first} ${p.last}`, first_name: p.first, middle_name: p.middle, last_name: p.last,
      roles: ['supervisor'], status: 'active', last_accessibility_at: new Date().toISOString(),
    }, { onConflict: 'id' }))
    accounts.set(p.employeeId, uid)
  }
  return accounts
}

async function pooled(items, width, fn) {
  let next = 0
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < items.length) await fn(items[next++])
  }))
}

async function listSubmissionIds(sb) {
  const ids = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('inspection_submissions').select('id').eq('detachment_id', DET.id).order('id').range(from, from + 999)
    if (error) throw new Error(`[guides] inspections: list submissions: ${error.message}`)
    ids.push(...data.map((r) => r.id).filter((id) => id.startsWith(SUB_PREFIX)))
    if (data.length < 1000) break
  }
  return ids
}

async function deleteSubmissions({ sb, run }) {
  const ids = await listSubmissionIds(sb)
  for (let i = 0; i < ids.length; i += 50) {
    await run('inspection_submissions', sb.from('inspection_submissions').delete().in('id', ids.slice(i, i + 50)))
  }
}

export async function seed(ctx) {
  const { sb, run, password, today } = ctx
  const nowMs = Date.now()
  const accounts = await ensureAccounts(ctx)
  const photoUrl = await ensurePhoto(ctx)

  // ── Configuration ──────────────────────────────────────────────────────────
  await run('quadrants', sb.from('inspection_quadrants').upsert(QUADRANTS.map((q, i) => ({
    id: q.id, detachment_id: DET.id, name: q.name, sort_order: q.sort_order, color: ['#2563eb', '#7c3aed', '#d97706'][i],
  })), { onConflict: 'id' }))
  await run('quadrant posts (clear)', sb.from('inspection_quadrant_posts').delete().in('quadrant_id', QUADRANTS.map((q) => q.id)))
  await run('quadrant posts', sb.from('inspection_quadrant_posts').insert(guardPosts.map((p) => ({ quadrant_id: quadrantBy[p.quadrant].id, post_id: p.id }))))
  for (const q of QUADRANTS) {
    await run('post areas', sb.from('detachment_posts').update({ area_id: q.id }).in('id', guardPosts.filter((p) => p.quadrant === q.name).map((p) => p.id)))
  }
  await run('inspection_configs', sb.from('inspection_configs').upsert({
    id: CONFIG_ID, detachment_id: DET.id, enabled: true, target_pct: 90,
    distance_threshold_m: 200, backfill_min_count: 5, backfill_window_min: 20, backfill_near_end_min: 45,
  }, { onConflict: 'detachment_id' }))

  await run('inspection_templates', sb.from('inspection_templates').upsert(
    { id: TEMPLATE_ID, detachment_id: DET.id, name: 'Post Inspection Form', status: 'active' }, { onConflict: 'id' }))
  await run('inspection_template_versions', sb.from('inspection_template_versions').upsert(
    { id: VERSION_ID, template_id: TEMPLATE_ID, version_no: 1, published_at: new Date(pht(addDays(today, -20), 8 * 60 + 15)).toISOString() }, { onConflict: 'id' }))
  await run('inspection_questions', sb.from('inspection_questions').upsert(QUESTIONS.map((q) => ({
    id: q.id, version_id: VERSION_ID, question_key: q.key, section_label: q.section, label: q.label, type: q.type,
    options: q.options, required: q.required, flag_rule: q.flag, sort_order: q.sort_order,
  })), { onConflict: 'id' }))
  await run('inspection_templates.current_version_id', sb.from('inspection_templates').update({ current_version_id: VERSION_ID }).eq('id', TEMPLATE_ID))

  await run('inspection_round_windows', sb.from('inspection_round_windows').upsert(
    ['DS', 'NS'].flatMap((shift, si) => WINDOWS[shift].map(([s, e], i) => ({
      id: guideId('e1f0', si * 10 + i + 1), detachment_id: DET.id, shift, round_no: i + 1, start_time: hhmm(s), end_time: hhmm(e),
    }))), { onConflict: 'id' }))
  await run('inspection_assignments', sb.from('inspection_assignments').upsert(ASSIGNMENTS.map((a) => ({
    id: a.id, detachment_id: DET.id, supervisory_post_id: postBy[a.sup].id, shift: a.shift,
    covers_all: a.quadrant === null, quadrant_ids: a.quadrant === null ? [] : [quadrantBy[a.quadrant].id],
    rounds_per_shift: a.rounds, required_checks_per_shift: a.required, is_active: true,
  })), { onConflict: 'id' }))

  // ── Filings ────────────────────────────────────────────────────────────────
  const history = darHistoryDays(today)
  const { data: darRows, error: darErr } = await sb.from('dar_entries')
    .select('id, post_id, work_date, shift, guard_id, status_code')
    .eq('detachment_id', DET.id).gte('work_date', history[0] ?? today).lte('work_date', today).limit(5000)
  if (darErr) throw new Error(`[guides] inspections: read DAR: ${darErr.message}`)
  if (!darRows || darRows.length === 0) throw new Error('[guides] inspections: no DAR rows — seed the dar section first')
  const darByKey = new Map(darRows.map((r) => [`${r.post_id}|${r.work_date}|${r.shift}`, r]))
  const nameById = new Map([...GUARDS, ...SUPERVISORS].map((p) => [p.employeeId, p.fullName]))

  const filings = planFilings(today, nowMs, history)
  const { subs, answers } = buildRows({ filings, darByKey, nameById, accounts, photoUrl })
  const findings = deriveFindings({ subs, answers, today, nowMs })

  await deleteSubmissions(ctx)
  for (let i = 0; i < subs.length; i += 200) {
    // filed_at is stamped by a trigger on insert; it is corrected below.
    await run('inspection_submissions', sb.from('inspection_submissions').insert(subs.slice(i, i + 200).map(({ filedAt: _f, ...row }) => row)))
  }
  await pooled(subs, 20, async (s) => {
    const { error } = await sb.from('inspection_submissions').update({ filed_at: s.filedAt, created_at: s.filedAt }).eq('id', s.id)
    if (error) throw new Error(`[guides] inspections: set filed_at: ${error.message}`)
  })
  for (let i = 0; i < answers.length; i += 1000) {
    await run('inspection_answers', sb.from('inspection_answers').insert(answers.slice(i, i + 1000)))
  }
  for (let i = 0; i < findings.length; i += 200) {
    await run('inspection_findings', sb.from('inspection_findings').insert(findings.slice(i, i + 200)))
  }
  console.log(`[guides] inspections: ${subs.length} filings, ${answers.length} answers, ${findings.length} findings`)
}

export async function revert(ctx) {
  const { sb, run } = ctx
  await deleteSubmissions(ctx)
  await run('inspection_assignments', sb.from('inspection_assignments').delete().eq('detachment_id', DET.id))
  await run('inspection_round_windows', sb.from('inspection_round_windows').delete().eq('detachment_id', DET.id))
  await run('inspection_templates', sb.from('inspection_templates').delete().eq('detachment_id', DET.id))
  await run('inspection_configs', sb.from('inspection_configs').delete().eq('detachment_id', DET.id))
  await run('post areas', sb.from('detachment_posts').update({ area_id: null }).eq('detachment_id', DET.id))
  await run('inspection_quadrants', sb.from('inspection_quadrants').delete().eq('detachment_id', DET.id))
  const uids = SUPERVISORS.map((_, i) => guideId(ACCOUNT_KIND, 10 + i))
  await run('supervisor profiles', sb.from('profiles').delete().in('id', uids))
  for (const uid of uids) {
    const { error } = await sb.auth.admin.deleteUser(uid)
    if (error && !/not found/i.test(error.message)) throw new Error(`[guides] delete supervisor account: ${error.message}`)
  }
}
