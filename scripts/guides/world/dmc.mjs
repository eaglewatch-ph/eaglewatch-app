// scripts/guides/world/dmc.mjs
//
// Guide-world section "dmc": the guards' own sound-offs, which the DMC pivot
// (Supervisors Portal → Manhour Chart (DMC)) and the Manhour Deviation page are built from.
//
// WHAT IT SEEDS
//   • Start / End of Duty sound-offs (and Day-off sound-offs) for every guard at
//     Harborview Exchange over the PREVIOUS payroll cut-off and the CURRENT one up
//     to yesterday. The database triggers (trg_upsert_dtr → apply_soundoff_to_dtr,
//     trg_dtr_recompute_flags) turn them into dtr_entries and flags exactly as in
//     production — nothing is written to dtr_entries by hand except the
//     supervisor's confirmations and one hand edit, which only a person can make.
//     Today is left empty on purpose: the roster section (T3) owns today's arrivals.
//   • A sound-off account (auth user + profile + employees.user_id) for every guide
//     guard. The cell card prints "Submitted by <name>" by looking the submitter up
//     through employees.user_id, and guard_soundoffs.submitted_by must be a real
//     auth user. Sound-offs are submitted by the guard, so each guard has an account.
//   • One synthetic photo (a drawn lobby with a uniformed silhouette — no person, no
//     text), rendered here with Playwright and uploaded to the public `photos`
//     bucket. Every sound-off points at its own copy (one file per day and type), so the
//     page's "Reused photo" badge (same photo twice for one guard) never fires. No ?query on
//     a link: lib/storage/media-ref.ts refuses such a key and the card then says "No photo".
//   • The payroll calendar: the three guide sites are put on payroll batch 1 (a row
//     the migrations already hold: cut-offs 1–15 and 16–end) and one payroll_periods
//     row per cut-off (code = half-month number + 2-digit year, e.g. 1926 = Oct 1–15
//     2026) from 12 cut-offs back to the next one, all open, so the DMC period list,
//     the audit cards' "Batch 1 / Period 1826" and the period locks behave as live.
//
// WHY THE NUMBERS ARE WHAT THEY ARE
//   Harborview is authorized 20 day + 11 night guards a day (19 + 11 on Sundays,
//   see base.mjs) and has 34 guards: 21 on days, 13 on nights, each resting one day
//   in seven, so a day shows 18 day + 11–12 night guards present. That keeps the
//   total present at or under the authorized 31 (30 on Sundays) — one more and the
//   database would flag every present cell "Duplicate sound-off" (purple) — and
//   leaves the site a little under on day shift, which is what makes it the red ▼
//   row on the Manhour Deviation page. Cells run 12 h (the IDOF hours_per_day).
//   Start times scatter ±10 minutes around the duty start so End times land at or
//   just inside the duty end (a clock past end + 15 min would flag an extension).
//
//   The cells worth looking at sit on three consecutive columns (today−5 … today−3)
//   in the first rows alphabetically, which is where the phone figure is framed:
//   two over-authorized (amber), one under (sky blue), three missing End (red), one
//   hand edit (✎), confirmed dots, "D" day-offs and a few blank days ("x").
//
// Fixed ids: guideId('a101'|'a102'|'a103', n) are sound-offs / duty extensions /
// undertime reports (n = (guard·400 + day-number)·4 + type, so a different capture
// day never reuses an id for another date), 'a1a0' guard accounts, 'a1c0' payroll
// periods. Section "deviation" reuses the helpers exported here for the other two sites.

import {
  DETACHMENTS, DMC_DAYS, GUARDS, GUIDE_SUPERVISOR, SUPERVISORS, addDays, cutoffOf, guideId,
} from '../guide-world.mjs'
import { arrivalOrderDate } from './roster.mjs'

export const PHOTO_PATH = 'guide-world/soundoff-lobby.jpg'
const soundoffPhotoPath = (date, type) => `guide-world/soundoff-${date}-${type}.jpg`
const PHOTOS_BUCKET = 'photos'

const DAY_MS = 86_400_000
const EPOCH = Date.UTC(2026, 0, 1)
const KIND_ID = { harborview: 'a101', lakeside: 'a301', bayfront: 'a301' }
const TYPE_CODE = { start: 0, end: 1, day_off: 2 }

export const dayNumber = (date) => {
  const [y, m, d] = date.split('-').map(Number)
  return Math.round((Date.UTC(y, m - 1, d) - EPOCH) / DAY_MS)
}
const hash = (a, b, c = 0) => (((a + 1) * 73856093) ^ ((b + 1) * 19349663) ^ ((c + 1) * 83492791)) >>> 0

/** The two cut-offs the section covers: the one just ended and the current one. */
export function periodsFor(today) {
  const current = cutoffOf(today)
  const previous = cutoffOf(addDays(current.start, -1))
  return { current, previous }
}

function* eachDate(start, end) {
  for (let d = start; d <= end; d = addDays(d, 1)) yield d
}

/** Dates of the previous cut-off plus the current one up to YESTERDAY. */
export function datesFor(today) {
  const { current, previous } = periodsFor(today)
  const last = addDays(today, -1) < current.end ? addDays(today, -1) : current.end
  return [...eachDate(previous.start, previous.end), ...eachDate(current.start, last)]
}

// ── Payroll calendar ────────────────────────────────────────────────────────
function periodCode(cut) {
  const [y, m, d] = cut.start.split('-').map(Number)
  const ordinal = (m - 1) * 2 + (d <= 15 ? 1 : 2)
  return { code: `${String(ordinal).padStart(2, '0')}${String(y % 100).padStart(2, '0')}`, key: y * 100 + ordinal }
}

/** Puts the guide sites on payroll batch 1 and writes 14 open cut-offs. Idempotent; shared by audits/deviation. */
export async function ensureCalendar({ sb, run, today }) {
  const { data: batch, error } = await sb.from('payroll_batches').select('id').eq('batch_number', 1).maybeSingle()
  if (error || !batch) throw new Error(`[guides] payroll batch 1 missing: ${error?.message ?? 'no row'}`)
  const cuts = []
  let cut = cutoffOf(today)
  const next = cutoffOf(addDays(cut.end, 1))
  for (let i = 0; i < 13; i++) { cuts.unshift(cut); cut = cutoffOf(addDays(cut.start, -1)) }
  cuts.push(next)
  await run('payroll_periods', sb.from('payroll_periods').upsert(cuts.map((c) => {
    const { code, key } = periodCode(c)
    return {
      id: guideId('a1c0', key), batch_id: batch.id, period_code: code, start_date: c.start, end_date: c.end,
      dmc_submission_date: addDays(c.end, 1), payroll_release_date: addDays(c.end, 4), status: 'open',
    }
  }), { onConflict: 'id' }))
  await run('detachments.batch_id', sb.from('detachments').update({ batch_id: batch.id }).in('id', Object.values(DETACHMENTS).map((d) => d.id)))
}

// ── Guard accounts ──────────────────────────────────────────────────────────
const accountId = (g) => guideId('a1a0', 100 + GUARDS.indexOf(g))

/** The auth user id a guard files sound-offs as (see the header). */
export const submitterId = accountId

export async function ensureGuardAccounts({ sb, run, password }) {
  const { data: have } = await sb.from('employees').select('id, user_id').in('id', GUARDS.map((g) => g.employeeId))
  const linked = new Map((have ?? []).map((e) => [e.id, e.user_id]))
  for (const g of GUARDS) {
    const uid = accountId(g)
    if (linked.get(g.employeeId) === uid) continue
    const { data: existing } = await sb.auth.admin.getUserById(uid)
    if (!existing?.user) {
      const { error } = await sb.auth.admin.createUser({
        id: uid, email: `guard-${g.guardCode}+synthetic@eaglewatch.test`, password, email_confirm: true,
      })
      if (error) throw new Error(`[guides] create guard account ${g.guardCode}: ${error.message}`)
    }
    await run('guard profile', sb.from('profiles').upsert({
      id: uid, email: `guard-${g.guardCode}+synthetic@eaglewatch.test`, full_name: g.fullName,
      first_name: g.first, middle_name: g.middle, last_name: g.last,
      roles: ['guard'], status: 'active', last_accessibility_at: new Date().toISOString(),
    }, { onConflict: 'id' }))
    await run('employees.user_id', sb.from('employees').update({ user_id: uid }).eq('id', g.employeeId))
  }
}

// ── The synthetic photo ─────────────────────────────────────────────────────
// A drawn lobby entrance with a uniformed silhouette (flat shapes, no face, no
// lettering). Rendered to JPEG with headless Chromium so a reseed recreates it.
const SCENE = `
<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480" viewBox="0 0 480 480">
  <defs>
    <linearGradient id="wall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e8edf3"/><stop offset="1" stop-color="#c9d3df"/></linearGradient>
    <linearGradient id="glass" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#bcd7ea"/><stop offset="0.55" stop-color="#8fb4cf"/><stop offset="1" stop-color="#a8c8de"/></linearGradient>
    <linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a7b1bd"/><stop offset="1" stop-color="#7f8b99"/></linearGradient>
  </defs>
  <rect width="480" height="480" fill="url(#wall)"/>
  <rect x="0" y="0" width="480" height="26" fill="#f6f8fb"/>
  <rect x="60" y="9" width="360" height="8" rx="4" fill="#ffffff"/>
  <rect x="58" y="62" width="364" height="276" fill="#2d3846"/>
  <rect x="68" y="72" width="164" height="266" fill="url(#glass)"/>
  <rect x="248" y="72" width="164" height="266" fill="url(#glass)"/>
  <path d="M68 72 L160 72 L68 200 Z" fill="#ffffff" opacity="0.18"/>
  <path d="M248 72 L340 72 L248 200 Z" fill="#ffffff" opacity="0.18"/>
  <rect x="222" y="190" width="6" height="64" rx="3" fill="#dfe6ee"/>
  <rect x="252" y="190" width="6" height="64" rx="3" fill="#dfe6ee"/>
  <rect x="0" y="338" width="480" height="142" fill="url(#floor)"/>
  <g stroke="#97a2af" stroke-width="2" opacity="0.7">
    <line x1="0" y1="392" x2="480" y2="392"/><line x1="0" y1="440" x2="480" y2="440"/>
    <line x1="120" y1="338" x2="40" y2="480"/><line x1="240" y1="338" x2="240" y2="480"/><line x1="360" y1="338" x2="440" y2="480"/>
  </g>
  <rect x="14" y="296" width="70" height="52" rx="4" fill="#6b5b4b"/><rect x="10" y="288" width="78" height="12" rx="4" fill="#85735f"/>
  <ellipse cx="240" cy="470" rx="104" ry="14" fill="#000" opacity="0.16"/>
  <!-- guard: cap, head, neck, jacket, arms, belt, trousers -->
  <path d="M190 300 Q190 244 240 238 Q290 244 290 300 L290 440 L190 440 Z" fill="#22344f"/>
  <path d="M205 440 L205 468 L238 468 L238 440 Z M242 440 L242 468 L275 468 L275 440 Z" fill="#15202f"/>
  <rect x="188" y="372" width="104" height="12" fill="#10161f"/><rect x="232" y="372" width="16" height="12" fill="#c9a43a"/>
  <path d="M190 262 L160 330 L176 338 L202 290 Z M290 262 L320 330 L304 338 L278 290 Z" fill="#1c2c44"/>
  <rect x="226" y="222" width="28" height="22" fill="#4a3a30"/>
  <circle cx="240" cy="198" r="34" fill="#5a4636"/>
  <path d="M202 192 Q202 150 240 148 Q278 150 278 192 L278 184 Q240 170 202 184 Z" fill="#1b2a42"/>
  <rect x="198" y="184" width="84" height="8" rx="4" fill="#111c2d"/>
  <circle cx="240" cy="168" r="7" fill="#c9a43a"/>
  <rect x="206" y="258" width="22" height="6" fill="#c9a43a"/><rect x="252" y="258" width="22" height="6" fill="#c9a43a"/>
  <rect x="254" y="296" width="24" height="12" rx="2" fill="#e8edf3"/>
  <circle cx="226" cy="300" r="3" fill="#c9a43a"/><circle cx="226" cy="324" r="3" fill="#c9a43a"/><circle cx="226" cy="348" r="3" fill="#c9a43a"/>
</svg>`

let rendered = null
/** The drawn photo's bytes, rendered once per run (three sections upload it). */
const photoBytes = () => (rendered ??= renderPhoto())

async function renderPhoto() {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 480, height: 480 } })
    await page.setContent(`<html><body style="margin:0;background:#fff">${SCENE}</body></html>`)
    return await page.screenshot({ type: 'jpeg', quality: 84 })
  } finally {
    await browser.close()
  }
}

export async function ensurePhoto({ sb }) {
  const body = await photoBytes()
  const { error } = await sb.storage.from(PHOTOS_BUCKET).upload(PHOTO_PATH, body, { contentType: 'image/jpeg', upsert: true })
  if (error) throw new Error(`[guides] upload sound-off photo: ${error.message}`)
  return sb.storage.from(PHOTOS_BUCKET).getPublicUrl(PHOTO_PATH).data.publicUrl
}

/** Uploads one copy of the photo per day and type; returns the link planSite derives each sound-off's own link from. */
export async function ensureSoundoffPhotos(ctx) {
  const photoUrl = await ensurePhoto(ctx)
  const body = await photoBytes()
  const paths = datesFor(ctx.today).flatMap((date) => ['start', 'end'].map((type) => soundoffPhotoPath(date, type)))
  for (let i = 0; i < paths.length; i += 16) {
    await Promise.all(paths.slice(i, i + 16).map(async (file) => {
      const { error } = await ctx.sb.storage.from(PHOTOS_BUCKET).upload(file, body, { contentType: 'image/jpeg', upsert: true })
      if (error) throw new Error(`[guides] upload sound-off photo ${file}: ${error.message}`)
    }))
  }
  return photoUrl
}

// ── Schedules ───────────────────────────────────────────────────────────────
// Shift groups per site. Harborview's night guards are named (not "the last 13")
// so day and night guards alternate down the alphabetical grid.
const HARBORVIEW_NIGHT = new Set([
  'Basilio', 'Calaguas', 'Fronda', 'Dizon', 'Lorenzana', 'Sabino', 'Mercado', 'Mangubat', 'Lumbao', 'Gaspar', 'Hizon', 'Magbanua', 'Umali',
])

/**
 * Who works which shift, and the day-off rotation, per site. Returns for each guard
 * { shift, pos } where pos is its place inside its shift group (the rotation key).
 */
function groupsFor(detKey, guards) {
  const shifts = guards.map((g, i) => {
    if (detKey === 'harborview') return HARBORVIEW_NIGHT.has(g.last) ? 'NS' : 'DS'
    if (detKey === 'lakeside') return i < 5 ? 'DS' : 'NS'
    return i < 4 ? 'DS' : 'NS'
  })
  const seen = { DS: 0, NS: 0 }
  return guards.map((g, i) => ({ guard: g, shift: shifts[i], pos: seen[shifts[i]]++ }))
}

/** True when the guard rests on `dn`. Each site's rule keeps present headcount at (or just under) authorization. */
function isOff(detKey, { shift, pos }, dn) {
  if (detKey === 'harborview') return (dn + pos) % 7 === 0
  if (detKey === 'lakeside') return shift === 'DS' ? pos === dn % 5 : pos === dn % 3
  return shift === 'DS' ? pos === dn % 4 : (dn + pos * 3) % 7 === 0
}

/** Hours a present guard renders: Lakeside runs half its days at 14 h (the site that ends up over). */
function plainHours(detKey, guardIdx, dn) {
  if (detKey === 'lakeside') return hash(guardIdx, dn, 7) % 2 === 0 ? 14 : 12
  return 12
}

/**
 * The cells the figures are framed on: by day offset from today, the kind of cell and who gets
 * it. Candidates are the first rows of the alphabetical grid (so they sit under the legend on a
 * phone); the first one who is on day shift that date takes the cell. Day shift only: a night
 * guard's End lands on the next calendar day, which the grid files under that day.
 */
const CANDIDATES = ['Abesamis', 'Alcaraz', 'Basilio', 'Benitez', 'Bernal', 'Cabangbang', 'Calaguas', 'Dalusong', 'Dizon', 'Encarnacion', 'Fajardo', 'Fronda']
const SLOTS = [
  { off: -DMC_DAYS.first, kind: 'missing_end', first: 'Benitez' },
  { off: -DMC_DAYS.middle, kind: 'ext14', first: 'Alcaraz' },          // the cell card: Past end by 2h
  { off: -DMC_DAYS.middle, kind: 'under9', first: 'Cabangbang' },
  { off: -DMC_DAYS.middle, kind: 'missing_end', first: 'Fajardo' },
  { off: -DMC_DAYS.last, kind: 'ext14', first: 'Bernal' },
  { off: -DMC_DAYS.last, kind: 'missing_end', first: 'Abesamis' },
  { off: -DMC_DAYS.last, kind: 'edited', first: 'Dalusong' },
]
// The supervisors named on the DAR rota (their posts hold DC/ADC/T1S/T2S/RS) sound off too; the
// guide supervisor files theirs on their behalf, as an SA may — it saves giving six more people
// a login, and it is the only way the DAR's own 12-hour-plus-minutes spans get replaced by clean
// 12.00 h sound-off cells (otherwise nearly every supervisor cell reads "over authorized").
const SUP_GROUPS = [...SUPERVISORS, GUIDE_SUPERVISOR].map((p, i) => ({
  guard: p, shift: 'DS', pos: -1, gi: 100 + i, isSup: true, submitter: GUIDE_SUPERVISOR.userId,
}))
const CONFIRM_ALSO = new Set(['Encarnacion', 'Bernal', 'Galvez', 'Alcaraz'])

function pickSpecials(offset, dsToday) {
  const out = new Map()
  for (const slot of SLOTS.filter((x) => x.off === offset)) {
    const order = [slot.first, ...CANDIDATES.filter((c) => c !== slot.first)]
    const who = order.find((c) => dsToday.has(c) && !out.has(c))
    if (who) out.set(who, slot.kind)
  }
  return out
}

/**
 * Who was on shift each current-cut-off day according to the site's submitted DAR (the roster
 * section's rota): the sound-offs of a day mirror it, so the DMC and the DAR tell one story.
 * Returns null when no DAR rows exist (section "dar" not seeded): the own rota below applies.
 */
export async function loadRota(sb, detKey, today) {
  const det = DETACHMENTS[detKey]
  const { current } = periodsFor(today)
  const { data } = await sb.from('dar_entries')
    .select('guard_id, work_date, shift, status_code, draft_or_submitted')
    .eq('detachment_id', det.id).gte('work_date', current.start).lt('work_date', today).not('guard_id', 'is', null)
    .in('draft_or_submitted', ['submitted', 'amended'])
  if (!data?.length) return null
  const present = new Map(), away = new Map()
  for (const r of data) {
    const into = r.status_code === 'present' ? present : away
    if (!into.has(r.work_date)) into.set(r.work_date, new Map())
    into.get(r.work_date).set(r.guard_id, r.shift)
  }
  return { present, away }
}

/**
 * Build every row for one site: sound-offs (+ duty extensions / undertime reports for the
 * specials) and the dtr cells to confirm / hand-edit / blank afterwards. `rota` (loadRota) drives
 * the current cut-off; the previous one, and sites without a DAR rota, use the own rota
 * (groupsFor / isOff). `periodsOnly: 'previous'` stops at the previous cut-off.
 */
export function planSite({ detKey, today, photoUrl, withSpecials, rota = null, periodsOnly = null }) {
  const det = DETACHMENTS[detKey]
  const guards = GUARDS.filter((g) => g.detachment === detKey)
  const groups = [...groupsFor(detKey, guards), ...(detKey === 'harborview' ? SUP_GROUPS : [])]
  const kind = KIND_ID[detKey]
  const { current, previous } = periodsFor(today)
  const soundoffs = [], extensions = [], undertimes = [], confirm = [], edits = [], clearEnds = []
  const dutyStart = { DS: det.ds[0], NS: det.ns[0] }
  // A guard the DAR puts on nights one day and days the next would sound off the new Start before the
  // old End (07:00 both): that day is skipped, which leaves an "x" rather than an impossible overlap.
  const lastShift = new Map()
  const dates = periodsOnly === 'previous' ? [...eachDate(previous.start, previous.end)] : datesFor(today)

  for (const date of dates) {
    const dn = dayNumber(date)
    const useRota = !!rota && date >= current.start && rota.present.has(date)
    // A guard whose assignment order is in effect does not sound off here (roster.mjs seeds the arrivals).
    const inTransit = (grp) => {
      const from = detKey === 'harborview' && !grp.isSup ? arrivalOrderDate(grp.guard.employeeId, today) : null
      return from !== null && date >= from
    }
    const shiftOn = (grp) => (inTransit(grp) || (grp.isSup && !useRota) ? null : useRota ? rota.present.get(date).get(grp.guard.employeeId) ?? null : isOff(detKey, grp, dn) ? null : grp.shift)
    const skip = (grp) => shiftOn(grp) === 'DS' && lastShift.get(grp.guard.employeeId) === `${addDays(date, -1)}|NS`
    const dsToday = new Set(groups.filter((grp) => shiftOn(grp) === 'DS' && !skip(grp)).map((grp) => grp.guard.last))
    const specials = withSpecials && date >= current.start ? pickSpecials(dn - dayNumber(today), dsToday) : new Map()

    for (const grp of groups) {
      const g = grp.guard
      const gi = grp.gi ?? GUARDS.indexOf(g)
      const idFor = (type, k = kind) => guideId(k, (gi * 400 + dn) * 4 + TYPE_CODE[type])
      const jitter = ((hash(gi, dn, 1) % 19) - 10) // -10..+8 minutes around the duty start
      const gps = {
        latitude: +(det.latitude + ((hash(gi, dn, 2) % 61) - 30) / 100000).toFixed(6),
        longitude: +(det.longitude + ((hash(gi, dn, 3) % 61) - 30) / 100000).toFixed(6),
      }
      const shift = shiftOn(grp)
      if (shift && skip(grp)) continue
      if (shift) lastShift.set(g.employeeId, `${date}|${shift}`)
      if (!shift) {
        if (grp.isSup) continue
        // Rest day. A guard on leave or absent per the DAR files nothing. Most others file a
        // day-off; about one in five does not, which leaves an "x" in the grid.
        if (useRota && rota.away.get(date)?.has(g.employeeId)) continue
        if (useRota ? (dn + gi) % 3 !== 0 : hash(gi, dn, 4) % 5 === 0) continue
        soundoffs.push({
          id: idFor('day_off'), guard_id: g.employeeId, submitted_by: grp.submitter ?? accountId(g), detachment_id: det.id,
          shift: grp.shift, type: 'day_off', submitted_at: stamp(date, '09:00', hash(gi, dn, 5) % 40),
        })
        continue
      }
      const special = specials.get(g.last) ?? null
      const [h, m] = dutyStart[shift].split(':').map(Number)
      const startAt = new Date(Date.parse(`${date}T${pad(h)}:${pad(m)}:00+08:00`) + jitter * 60_000)
      const hours = special === 'ext14' ? 14 : special === 'under9' ? 9 : plainHours(detKey, gi, dn)
      soundoffs.push({
        id: idFor('start'), guard_id: g.employeeId, submitted_by: grp.submitter ?? accountId(g), detachment_id: det.id,
        shift, type: 'start', photo_url: photoUrl.replace(PHOTO_PATH, soundoffPhotoPath(date, 'start')), photo_source: 'camera',
        ...gps, submitted_at: startAt.toISOString(),
      })
      if (special === 'missing_end') {
        // The DAR already put an End on this cell; the guard never filed one, so blank it.
        clearEnds.push({ guard_id: g.employeeId, work_date: date })
        continue
      }
      const endAt = new Date(startAt.getTime() + hours * 3_600_000)
      const endRow = {
        id: idFor('end'), guard_id: g.employeeId, submitted_by: grp.submitter ?? accountId(g), detachment_id: det.id,
        shift, type: 'end', photo_url: photoUrl.replace(PHOTO_PATH, soundoffPhotoPath(date, 'end')), photo_source: 'camera',
        ...gps, submitted_at: endAt.toISOString(), hours_rendered: hours,
      }
      soundoffs.push(endRow)
      if (special === 'ext14') {
        extensions.push({
          id: idFor('end', 'a102'), guard_id: g.employeeId, submitted_by: grp.submitter ?? accountId(g), detachment_id: det.id,
          soundoff_id: endRow.id, work_date: date, prescribed_hours: 12, actual_hours: 14, extension_hours: 2,
          reason: 'Relief arrived late; stayed until turnover.', relief_arrived: true, review_status: 'pending',
        })
      }
      if (special === 'under9') {
        undertimes.push({
          id: idFor('end', 'a103'), guard_id: g.employeeId, submitted_by: grp.submitter ?? accountId(g), detachment_id: det.id,
          soundoff_id: endRow.id, work_date: date, prescribed_hours: 12, actual_hours: 9, shortage_hours: 3,
          reason: 'Released early after the relief arrived.', relief_arrived: true, review_status: 'pending',
        })
      }
      if (special === 'edited') edits.push({ guard_id: g.employeeId, work_date: date })
      // Confirmation: clean cells from before the last five days are confirmed, plus a few
      // that sit in the framed columns so they show the green dot beside unconfirmed ones.
      const old = dn <= dayNumber(today) - 5
      if (!special && (date < current.start || old || (withSpecials && CONFIRM_ALSO.has(g.last) && dn <= dayNumber(today) - 3))) {
        confirm.push({ guard_id: g.employeeId, work_date: date })
      }
    }
  }
  soundoffs.sort((x, y) => x.submitted_at.localeCompare(y.submitted_at))
  return { soundoffs, extensions, undertimes, confirm, edits, clearEnds }
}

const pad = (n) => String(n).padStart(2, '0')
function stamp(date, hhmm, minutesExtra = 0) {
  return new Date(Date.parse(`${date}T${hhmm}:00+08:00`) + minutesExtra * 60_000).toISOString()
}

async function insertChunks(run, label, sb, table, rows, size = 200) {
  for (let i = 0; i < rows.length; i += size) {
    await run(`${label} ${i}`, sb.from(table).upsert(rows.slice(i, i + size), { onConflict: 'id', ignoreDuplicates: true }))
  }
}

/** Writes a planned site, then the supervisor's confirmations and hand edits. */
export async function writeSite({ sb, run, today }, plan) {
  await insertChunks(run, 'guard_soundoffs', sb, 'guard_soundoffs', plan.soundoffs)
  if (plan.extensions.length) await insertChunks(run, 'duty_extensions', sb, 'duty_extensions', plan.extensions)
  if (plan.undertimes.length) await insertChunks(run, 'undertime_reports', sb, 'undertime_reports', plan.undertimes)

  for (const c of plan.clearEnds) {
    await run('blank End', sb.from('dtr_entries').update({
      time_out: null, hours_worked: null, hours_rendered: null, is_extension: false, is_undertime: false,
    }).eq('guard_id', c.guard_id).eq('work_date', c.work_date))
  }
  const byDate = new Map()
  for (const c of plan.confirm) {
    if (!byDate.has(c.work_date)) byDate.set(c.work_date, [])
    byDate.get(c.work_date).push(c.guard_id)
  }
  for (const [date, guardIds] of byDate) {
    await run('confirm dtr', sb.from('dtr_entries').update({
      confirmed_by: GUIDE_SUPERVISOR.userId, confirmed_at: stamp(addDays(date, 1), '09:30'),
    }).in('guard_id', guardIds).eq('work_date', date).is('confirmed_at', null).is('flag_type', null))
  }
  for (const e of plan.edits) {
    await run('hand-edit dtr', sb.from('dtr_entries').update({
      manually_edited_by: GUIDE_SUPERVISOR.userId, manually_edited_at: stamp(addDays(e.work_date, 1), '10:15'),
      edit_reason_code: 'schedule_change', edit_reason_detail: 'Swapped posts with a relief guard; confirmed against the post log.',
    }).eq('guard_id', e.guard_id).eq('work_date', e.work_date))
  }
}

const SOUNDOFF_RANGE = (k1, k2) => [`61de${k1}-0000-0000-0000-000000000000`, `61de${k2}-ffff-ffff-ffff-ffffffffffff`]

/** Removes everything this section's kinds wrote for the given sites (never rows with other ids). */
export async function revertSites({ sb, run, today }, detKeys, kinds) {
  const [lo, hi] = SOUNDOFF_RANGE(kinds[0], kinds[1])
  const guardIds = [
    ...GUARDS.filter((g) => detKeys.includes(g.detachment)).map((g) => g.employeeId),
    ...(detKeys.includes('harborview') ? [...SUPERVISORS, GUIDE_SUPERVISOR].map((p) => p.employeeId) : []),
  ]
  const { previous } = periodsFor(today)
  await run('undertime_reports', sb.from('undertime_reports').delete().gte('id', SOUNDOFF_RANGE('a103', 'a103')[0]).lte('id', SOUNDOFF_RANGE('a103', 'a103')[1]).in('guard_id', guardIds))
  await run('duty_extensions', sb.from('duty_extensions').delete().gte('id', SOUNDOFF_RANGE('a102', 'a102')[0]).lte('id', SOUNDOFF_RANGE('a102', 'a102')[1]).in('guard_id', guardIds))
  await run('guard_soundoffs', sb.from('guard_soundoffs').delete().gte('id', lo).lte('id', hi).in('guard_id', guardIds))
  // Deleting a sound-off re-derives its dtr cell; anything the triggers left behind for these
  // guards before today (cells with no sound-off left) goes too. Today's rows are another section's.
  await run('dtr_entries', sb.from('dtr_entries').delete().in('guard_id', guardIds).gte('work_date', previous.start).lt('work_date', today).eq('source', 'soundoff'))
}

// ── Section entry points ────────────────────────────────────────────────────
export async function seed(ctx) {
  const { sb, run, today } = ctx
  await ensureCalendar(ctx)
  await ensureGuardAccounts(ctx)
  const photoUrl = await ensureSoundoffPhotos(ctx)
  // Re-fire the triggers from scratch each run: a DAR (re)seed after ours rewrites the same dtr
  // cells, and ignoreDuplicates would otherwise leave them as the DAR left them.
  await revertSites(ctx, ['harborview'], ['a101', 'a101'])
  const rota = await loadRota(sb, 'harborview', today)
  await writeSite(ctx, planSite({ detKey: 'harborview', today, photoUrl, withSpecials: true, rota }))

  // The grid is derived from sound-offs only while the site's hours are not owned by its DAR. The check looks
  // at the current cut-off up to yesterday, so it only applies once that range holds a day: on the 1st and the
  // 16th the cut-off starts today and there is nothing to count yet.
  const { start: cutoffStart } = periodsFor(today).current
  if (cutoffStart < today) {
    const { count } = await sb.from('dtr_entries').select('id', { count: 'exact', head: true })
      .eq('detachment_id', DETACHMENTS.harborview.id).gte('work_date', cutoffStart).lt('work_date', today)
    if (!count) {
      throw new Error('[guides] dmc: Harborview has no dtr_entries for the current period after seeding — is its DAR the source of hours (detachments.dar_owns_hours_from)? The DMC figures need sound-off driven cells.')
    }
  }
}

export async function revert(ctx) {
  const { sb, run } = ctx
  await revertSites(ctx, ['harborview'], ['a101', 'a101'])
  // By listing, not by date: a revert on a later day must also find the copies an earlier seed made.
  const { data: photos, error: listErr } = await sb.storage.from(PHOTOS_BUCKET).list('guide-world', { limit: 1000, search: 'soundoff-' })
  if (listErr) throw new Error(`[guides] list sound-off photos: ${listErr.message}`)
  if (photos.length) await run('remove sound-off photos', sb.storage.from(PHOTOS_BUCKET).remove(photos.map((f) => `guide-world/${f.name}`)))
  // Guard accounts, calendar: shared with section "deviation", which reverts first.
  const uids = GUARDS.map(accountId)
  await run('employees.user_id', sb.from('employees').update({ user_id: null }).in('user_id', uids))
  await run('profiles', sb.from('profiles').delete().in('id', uids))
  for (const uid of uids) {
    const { error } = await sb.auth.admin.deleteUser(uid)
    if (error && !/not found/i.test(error.message)) throw new Error(`[guides] delete guard account: ${error.message}`)
  }
  // The payroll calendar is shared with section "dar" (same a1c0 ids, same batch): take it down only
  // when no DAR rows are left that print its Batch / Period, so `--revert dmc` alone never strips them.
  const { count: darRows } = await sb.from('dar_entries').select('id', { count: 'exact', head: true })
    .in('detachment_id', Object.values(DETACHMENTS).map((d) => d.id))
  if (!darRows) {
    await run('detachments.batch_id', sb.from('detachments').update({ batch_id: null }).in('id', Object.values(DETACHMENTS).map((d) => d.id)))
    await run('payroll_periods', sb.from('payroll_periods').delete().gte('id', SOUNDOFF_RANGE('a1c0', 'a1c0')[0]).lte('id', SOUNDOFF_RANGE('a1c0', 'a1c0')[1]))
  }
}
