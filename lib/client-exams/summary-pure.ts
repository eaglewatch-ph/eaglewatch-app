// Pure math for the client exam summary — no Supabase, no next/headers.
//
// Everything the page derives from raw rows lives here so it can be unit
// tested and reused by both the page and the CSV export route (which must
// produce the same numbers the screen shows).

import type {
  AppExamCell,
  ClientExamDef,
  ExamGuardRow,
  ExamRowFilter,
  ExamStoreRef,
  ExamSummaryStats,
  ExamSupervisorGroup,
  GuardExamStatus,
  GuardStatusSource,
} from './types'

/**
 * A GADC↔app disagreement worth flagging, in percentage points. The mockup's
 * "Score gap ≥ 15 pts" stat card and its row filter are the same number.
 */
export const GAP_THRESHOLD_PTS = 15

/**
 * Fixed-reliever detection thresholds. McDonald's guard rows carry a NULL
 * `employees.position`, so the position test alone finds nobody — duty history
 * is the fallback the owner approved for the covered-store label, applied to
 * the Regular/Fixed-Reliever call as well.
 *
 * A guard counts as a reliever when they worked 3+ of the client's stores in
 * the quarter, or worked 2 and no single store took most of their days (a
 * regular who was moved once still reads as Regular).
 */
export const RELIEVER_MIN_STORES = 3
export const RELIEVER_DOMINANT_SHARE = 0.6

export interface DutyStoreDay {
  detachmentId: string
  detachmentName: string
  days: number
}

/** Percent a raw client-sheet score represents, rounded to a whole number. */
export function scorePct(score: number | null, maxScore: number | null): number | null {
  if (score === null || maxScore === null || maxScore <= 0) return null
  return Math.round((score / maxScore) * 100)
}

export function isPassingScore(score: number | null, passScore: number | null): boolean | null {
  if (score === null || passScore === null) return null
  return score >= passScore
}

/**
 * Absolute gap in percentage points between the client-sheet score and the
 * in-app score for one column; null when either side is missing.
 */
export function cellGapPts(
  score: number | null,
  def: ClientExamDef,
  app: AppExamCell | undefined,
): number | null {
  if (def.kind !== 'score') return null
  if (!app || app.state !== 'taken') return null
  const pct = scorePct(score, def.maxScore)
  if (pct === null) return null
  return Math.abs(pct - app.scorePct)
}

export function rowGapPts(row: ExamGuardRow, defs: ClientExamDef[]): number | null {
  let worst: number | null = null
  for (const def of defs) {
    const gap = cellGapPts(row.gadc[def.examKey]?.score ?? null, def, row.app[def.examKey])
    if (gap !== null && (worst === null || gap > worst)) worst = gap
  }
  return worst
}

export function scoreDefs(defs: ClientExamDef[]): ClientExamDef[] {
  return defs.filter((d) => d.kind === 'score')
}

/** Every score column encoded for this guard. */
export function isFullyEncoded(row: ExamGuardRow, defs: ClientExamDef[]): boolean {
  const cols = scoreDefs(defs)
  if (cols.length === 0) return false
  return cols.every((d) => row.gadc[d.examKey]?.score != null)
}

export function hasAnyEncoded(row: ExamGuardRow, defs: ClientExamDef[]): boolean {
  return scoreDefs(defs).some((d) => row.gadc[d.examKey]?.score != null)
}

export function appTakenThisQuarter(row: ExamGuardRow, defs: ClientExamDef[]): boolean {
  return scoreDefs(defs).some((d) => row.app[d.examKey]?.state === 'taken')
}

/** Failed the client exam or the in-app exam on at least one column. */
export function hasFailure(row: ExamGuardRow, defs: ClientExamDef[]): boolean {
  return scoreDefs(defs).some((d) => {
    const gadcFail = isPassingScore(row.gadc[d.examKey]?.score ?? null, d.passScore) === false
    const app = row.app[d.examKey]
    const appFail = app?.state === 'taken' && !app.passed
    return gadcFail || appFail
  })
}

export interface SlotLinkRef {
  detachmentId: string
  slotNumber: number
}

/**
 * The Manpower masterlist slot a guard is linked to decides their home store
 * on this page. The owner curates slot links live, while
 * `employees.detachment_id` routinely lags a transfer — live case 2026-08-25:
 * San Pablo linked at McDo Northgrove (45 duty days) while his record still
 * said McDo SJDM Mulawin, so he was grouped under the wrong SA.
 *
 * Line slots (1–4) outrank the Group Reliever slot — a reliever is linked on
 * a whole group's slot-5 rows, so slot 5 alone shouldn't pin a line guard to
 * one branch. Ties resolve to the store with the most duty days this quarter,
 * then to the first link.
 */
export function resolveSlotHome(
  links: SlotLinkRef[],
  dutyDaysByDet: ReadonlyMap<string, number>,
): string | null {
  if (links.length === 0) return null
  const line = links.filter((l) => l.slotNumber !== 5)
  const pool = line.length > 0 ? line : links
  return pool.reduce((best, l) =>
    (dutyDaysByDet.get(l.detachmentId) ?? 0) > (dutyDaysByDet.get(best.detachmentId) ?? 0) ? l : best,
  ).detachmentId
}

export interface ExamHomeStoreInput {
  /** `resolveSlotHome()` over the links that point at one of the client's active stores. */
  slotHome: string | null
  /** `employees.detachment_id`, but only when it is one of the client's ACTIVE stores. */
  assignedDetachmentId: string | null
  /** Whether that assigned store falls inside the viewer's accessible set. */
  assignedInScope: boolean
  /** Busiest store this quarter INSIDE the viewer's scope — the borrowed-in anchor. */
  dutyAnchorInScope: string | null
}

/**
 * The one store a guard is judged against on this page: it decides which SA
 * group they appear under, whether their row is editable, and which store is
 * stamped on the score that gets saved.
 *
 * The precedence is the point of this helper. The grid (`loader.ts`) and the
 * save action (`exam-summary/actions.ts`) used to derive it independently, and
 * they disagreed: the grid ranks the Manpower slot link above the employee
 * record, the save gate only knew about the record and duty history. Live case
 * 2026-08-26 — Taslimin sat in JO Marlon's Caloocan-MCU slot with his record
 * still on Timog Tobias, so the grid rendered an editable row that the server
 * then refused with "That store is outside your assigned stores." One rule,
 * one function, both callers.
 *
 * Order:
 *  1. SLOT — the Manpower masterlist is curated live; the record lags transfers.
 *  2. ASSIGNED — the record's store, when it is one of the client's stores AND
 *     inside the viewer's scope.
 *  3. BORROWED IN — no slot, assigned elsewhere: the store they actually worked
 *     most inside the viewer's scope.
 * The trailing fallback returns the out-of-scope assigned store rather than
 * null, so the caller can name it ("posted to X, which isn't one of your
 * stores") instead of a blank refusal. Callers must still scope-check the
 * result — this resolves WHICH store, never WHETHER you may edit it.
 */
export function resolveExamHomeStore(input: ExamHomeStoreInput): string | null {
  if (input.slotHome) return input.slotHome
  if (input.assignedDetachmentId && input.assignedInScope) return input.assignedDetachmentId
  return input.dutyAnchorInScope ?? input.assignedDetachmentId
}

/**
 * Regular vs Fixed Reliever. `position` wins when it says so (the app's own
 * `%reliever%` convention); otherwise duty history decides.
 */
export function deriveGuardStatus(
  position: string | null,
  duty: DutyStoreDay[],
): { status: GuardExamStatus; source: GuardStatusSource } {
  if ((position ?? '').toLowerCase().includes('reliever')) {
    return { status: 'reliever', source: 'position' }
  }
  if (duty.length >= RELIEVER_MIN_STORES) return { status: 'reliever', source: 'duty' }
  if (duty.length >= 2) {
    const total = duty.reduce((sum, d) => sum + d.days, 0)
    const top = Math.max(...duty.map((d) => d.days))
    if (total > 0 && top / total < RELIEVER_DOMINANT_SHARE) {
      return { status: 'reliever', source: 'duty' }
    }
  }
  return { status: 'regular', source: duty.length > 0 ? 'duty' : 'default' }
}

/**
 * AWOL states. A guard here has stopped reporting and is out of contact, so
 * there is nobody to sit down for a client exam — not now, and not for the
 * rest of the encoding window. They leave the roster even when they worked
 * part of the quarter before disappearing.
 *
 * That last clause is the difference from discipline below, and it is drawn
 * from a real row: Bautista (18641) worked six days of 2026-Q2 and vanished on
 * 14 May with six weeks of the quarter still to run. The old rule kept him
 * because "worked the quarter" was true; his SA was left with a permanently
 * unfillable row and no way to tell why.
 */
export const EXAM_AWOL_STATUSES = [
  'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
] as const

/**
 * Discipline states. Unlike AWOL these guards are still in contact and still
 * employed — a suspension ends, an investigation closes — so they keep the
 * softer test: they stay if they actually worked the quarter.
 */
export const EXAM_DISCIPLINE_STATUSES = ['under_investigation', 'suspended'] as const

/**
 * Every "out" state the roster reasons about. Union of the two above; the
 * distinction between them is what `isExamRosterEligible` acts on.
 *
 * Deliberately NOT the five permanent-out statuses: those never reach the
 * roster at all (the loader excludes them at the query).
 */
export const EXAM_OUT_STATUSES = [
  ...EXAM_DISCIPLINE_STATUSES,
  ...EXAM_AWOL_STATUSES,
] as const

export interface RosterEligibilityInput {
  /** `employees.status`. */
  status: string | null
  /** True when `employees.detachment_id` points at one of THIS client's active stores. */
  assignedToClient: boolean
  /** Duty days at this client's stores inside the quarter. */
  dutyDaysInQuarter: number
  /** Last present-duty day at this client's stores, `YYYY-MM-DD`, or null. */
  lastClientDay: string | null
  /** Last present-duty day at ANY detachment, `YYYY-MM-DD`, or null. */
  lastAnyDay: string | null
  /** Last day of the quarter being encoded, `YYYY-MM-DD`. */
  quarterEnd: string
  /**
   * True when at least one NUMERIC score is already encoded for this guard and
   * quarter. A text-only cell does not count — JO Ruperto typed "resigned" into
   * the RGM-feedback box for a guard who never worked a day, which is a note
   * about the roster being wrong, not exam data worth preserving.
   */
  hasEncodedScore: boolean
}

/**
 * Has this guard moved on to a different client?
 *
 * `employees.detachment_id` alone cannot answer this — it lags transfers in
 * both directions — so duty decides. A guard has left when their record no
 * longer points at this client AND they are not still actively working it,
 * where "still actively working" means their latest duty day at this client is
 * after the quarter ended AND is at least as recent as their latest duty day
 * anywhere.
 *
 * The second half is what keeps a reliever: [name removed]'s record said Abiva while he
 * worked seven McDonald's stores, and his latest McDonald's day WAS his latest
 * day anywhere, so he stays. [name removed]'s latest McDonald's day (12 Aug) was older
 * than his latest day anywhere (25 Aug, a Shell site), so he goes.
 */
export function hasLeftClient(input: RosterEligibilityInput): boolean {
  if (input.assignedToClient) return false
  const { lastClientDay, lastAnyDay, quarterEnd } = input
  if (lastClientDay === null) return true
  const workedSinceQuarter = lastClientDay > quarterEnd
  const stillTheirLatest = lastAnyDay === null || lastClientDay >= lastAnyDay
  return !(workedSinceQuarter && stillTheirLatest)
}

/**
 * Does this guard belong on the client's exam roster for the quarter?
 *
 * An already-encoded numeric score always wins — once an SA has typed a real
 * score, hiding the row would hide their work and make the number
 * uneditable. Everything else is a judgement about whether the guard can
 * actually be examined:
 *   • gone to another client        → no
 *   • AWOL                          → no, whether or not they worked the quarter
 *   • on discipline and never worked the quarter → no
 *   • otherwise                     → yes
 *
 * AWOL and discipline are split because they answer the question differently.
 * "Did they work the quarter?" is a fair proxy for examinable while the guard
 * is still reachable — a suspension lifts and they sit the exam. Once a guard
 * is AWOL nobody can put the paper in front of them regardless of what they
 * did in April, so quarter duty stops being evidence of anything.
 */
export function isExamRosterEligible(input: RosterEligibilityInput): boolean {
  if (input.hasEncodedScore) return true
  if (hasLeftClient(input)) return false
  const status = input.status ?? ''
  if ((EXAM_AWOL_STATUSES as readonly string[]).includes(status)) return false
  const isDiscipline = (EXAM_DISCIPLINE_STATUSES as readonly string[]).includes(status)
  if (isDiscipline && input.dutyDaysInQuarter <= 0) return false
  return true
}

/**
 * Short badge for a guard who is on the roster but not plainly at post — a
 * leave, a discipline state, or an AWOL guard held on by an already-encoded
 * score. `null` means "nothing worth saying", which is the common case.
 *
 * The point is chase-ability: an SA looking at a blank row needs to know
 * whether the guard is reachable this week or not. `on_duty`, `borrowed` and
 * the in-process statuses deliberately return null — a badge on 189 of 192
 * rows would be noise, not signal.
 */
const EMPLOYMENT_CHIP_LABELS: Record<string, string> = {
  awol_unverified: 'AWOL',
  awol_confirmed: 'AWOL',
  awol_notice_sent: 'AWOL',
  under_investigation: 'INVESTIGATION',
  suspended: 'SUSPENDED',
  on_sick_leave: 'SICK LEAVE',
  on_emergency_leave: 'EMERG. LEAVE',
  on_vacation_leave: 'VACATION',
  on_maternity_leave: 'MATERNITY',
  on_paternity_leave: 'PATERNITY',
  on_educational_leave: 'STUDY LEAVE',
  on_training_leave: 'TRAINING',
  on_201_completion_leave: '201 LEAVE',
}

export function employmentChipLabel(status: string | null): string | null {
  if (!status) return null
  return EMPLOYMENT_CHIP_LABELS[status] ?? null
}

/**
 * The Store cell. A reliever shows every store they actually covered this
 * quarter ("Eastwood / Blueridge"); a regular shows their posting, falling back
 * to duty when the masterlist has no assignment.
 *
 * `storeRefs` carries the detachment id behind each name so the cell can link
 * every store it names — a reliever's cell is several distinct detachments, not
 * one. `storeRefs.map(r => r.name).join(' / ')` is `storeLabel` by construction:
 * the rendered text is identical whether or not the viewer gets links.
 */
export function deriveStoreLabel(
  status: GuardExamStatus,
  assigned: ExamStoreRef | null,
  duty: DutyStoreDay[],
): { storeLabel: string; coveredStoreNames: string[]; storeRefs: ExamStoreRef[] } {
  const coveredRefs: ExamStoreRef[] = [...duty]
    .sort((a, b) => b.days - a.days || a.detachmentName.localeCompare(b.detachmentName))
    .map((d) => ({ id: d.detachmentId, name: d.detachmentName }))
  const covered = coveredRefs.map((r) => r.name)
  if (status === 'reliever' && coveredRefs.length > 0) {
    return { storeLabel: covered.join(' / '), coveredStoreNames: covered, storeRefs: coveredRefs }
  }
  const home = assigned ?? coveredRefs[0] ?? { id: null, name: '— unassigned —' }
  return {
    storeLabel: home.name,
    coveredStoreNames: covered,
    storeRefs: [home],
  }
}

/** A blank GADC score cell, addressed the way the DOM addresses it. */
export interface BlankScoreTarget {
  employeeId: string
  examKey: string
  /** For the button's tooltip — "next blank: Dela Cruz, Juan". */
  fullName: string
}

/**
 * The first blank GADC score on the page, in the order the page renders, plus
 * how many blanks are left behind it.
 *
 * Only `editable` rows count. A row the viewer may not encode (out of scope, or
 * the quarter is closed) renders a disabled input, so "jumping" to it would put
 * the cursor nowhere and look broken — those rows are skipped, not merely
 * dimmed.
 *
 * Free-text columns (RGM feedback) are deliberately NOT gaps: they are optional
 * commentary, and counting them would leave the button permanently lit on a
 * fully-scored roster.
 *
 * Groups are walked exactly as the grid renders them, so the answer always
 * matches what the user is looking at. Pass the visible page to ask about the
 * page; pass every group to ask about the whole filter — `findNextBlankScore`
 * below does both and reconciles them.
 */
export function findBlankScores(
  groups: ExamSupervisorGroup[],
  defs: ClientExamDef[],
): { first: BlankScoreTarget | null; remaining: number } {
  const cols = scoreDefs(defs)
  let first: BlankScoreTarget | null = null
  let remaining = 0
  for (const group of groups) {
    for (const row of group.rows) {
      if (!row.editable) continue
      for (const d of cols) {
        if (row.gadc[d.examKey]?.score != null) continue
        remaining++
        if (!first) {
          first = { employeeId: row.employeeId, examKey: d.examKey, fullName: row.fullName }
        }
      }
    }
  }
  return { first, remaining }
}

/** Where the next blank score is, and what it costs to get there. */
export interface NextBlankScore {
  /** The cell to jump to; null when nothing in the current filter is blank. */
  target: BlankScoreTarget | null
  /** 1-based page the target sits on — equal to `currentPage` when it is already on screen. */
  page: number
  /** Blank score cells across every page of the current filter. */
  remaining: number
  /** Blank score cells on the page the user is looking at right now. */
  remainingOnPage: number
}

/**
 * The next blank GADC score **anywhere in the current filter**, not just on the
 * page in front of you.
 *
 * The page is paginated by supervisor group, and an SA who has finished their
 * own two groups would otherwise see the jump button simply vanish while a
 * dozen blanks sat one page over. So: prefer a gap on the page already shown
 * (no page change, no re-render, the cursor lands immediately), and only when
 * that page is clean walk **forward** to the next page that has one, wrapping
 * past the end back to page 1. Forward-then-wrap rather than
 * always-from-the-top, because an encoding session reads as one continuous
 * sweep — restarting at page 1 every time the current page went clean would
 * make the button walk backwards.
 *
 * `remaining` counts the whole filter (what the badge shows, so the number
 * doesn't drop to zero the moment one page is done); `remainingOnPage` is the
 * subset on screen, which is what tells the caller a page hop is coming.
 */
export function findNextBlankScore(
  groups: ExamSupervisorGroup[],
  defs: ClientExamDef[],
  groupsPerPage: number,
  currentPage: number,
): NextBlankScore {
  const perPage = Math.max(1, Math.floor(groupsPerPage))
  const pageCount = Math.max(1, Math.ceil(groups.length / perPage))
  const page = Math.min(Math.max(1, Math.floor(currentPage) || 1), pageCount)
  const pageGroups = (p: number) => groups.slice((p - 1) * perPage, p * perPage)

  // Pages partition `groups`, so this total is exactly the sum of the per-page
  // counts — one walk instead of `pageCount` of them.
  const { remaining } = findBlankScores(groups, defs)
  const onPage = findBlankScores(pageGroups(page), defs)
  if (onPage.first) {
    return { target: onPage.first, page, remaining, remainingOnPage: onPage.remaining }
  }

  for (let step = 1; step < pageCount; step++) {
    const p = ((page - 1 + step) % pageCount) + 1
    const hit = findBlankScores(pageGroups(p), defs).first
    if (hit) return { target: hit, page: p, remaining, remainingOnPage: 0 }
  }

  return { target: null, page, remaining, remainingOnPage: 0 }
}

/**
 * Every row-filter value, in the order the `<select>` offers them.
 *
 * Exported as data because the filter is URL-backed: `?filter=` arrives as an
 * arbitrary string from a shared link, a hand-typed URL or a stale bookmark,
 * and both the page loader and the CSV export route have to reject anything
 * that is not on this list rather than cast it and quietly filter by nothing.
 */
export const EXAM_ROW_FILTERS = [
  'all',
  'missing_gadc',
  'not_taken_app',
  'gap',
  'failed_either',
  'no_account',
] as const satisfies readonly ExamRowFilter[]

export function isExamRowFilter(value: string | null | undefined): value is ExamRowFilter {
  return !!value && (EXAM_ROW_FILTERS as readonly string[]).includes(value)
}

export function matchesFilter(
  row: ExamGuardRow,
  defs: ClientExamDef[],
  filter: ExamRowFilter,
): boolean {
  switch (filter) {
    case 'missing_gadc':
      return !isFullyEncoded(row, defs)
    case 'not_taken_app':
      return !appTakenThisQuarter(row, defs)
    case 'gap': {
      const gap = rowGapPts(row, defs)
      return gap !== null && gap >= GAP_THRESHOLD_PTS
    }
    case 'failed_either':
      return hasFailure(row, defs)
    case 'no_account':
      return !row.hasAppAccount
    case 'all':
    default:
      return true
  }
}

export function matchesSearch(row: ExamGuardRow, term: string): boolean {
  const q = term.trim().toLowerCase()
  if (!q) return true
  return (
    row.fullName.toLowerCase().includes(q) ||
    (row.guardCode ?? '').toLowerCase().includes(q) ||
    row.storeLabel.toLowerCase().includes(q) ||
    row.supervisorName.toLowerCase().includes(q)
  )
}

export function computeStats(rows: ExamGuardRow[], defs: ClientExamDef[]): ExamSummaryStats {
  const cols = scoreDefs(defs)
  let encodedComplete = 0
  let gadcPctSum = 0
  let gadcEncodedCells = 0
  let gadcPassCells = 0
  let appPctSum = 0
  let appCells = 0
  let appPassCells = 0
  let appTakenGuards = 0
  let gapGuards = 0
  let noAccountGuards = 0

  for (const row of rows) {
    if (isFullyEncoded(row, cols)) encodedComplete++
    if (!row.hasAppAccount) noAccountGuards++
    if (appTakenThisQuarter(row, cols)) appTakenGuards++
    const gap = rowGapPts(row, cols)
    if (gap !== null && gap >= GAP_THRESHOLD_PTS) gapGuards++

    for (const def of cols) {
      const score = row.gadc[def.examKey]?.score ?? null
      const pct = scorePct(score, def.maxScore)
      if (pct !== null) {
        gadcEncodedCells++
        gadcPctSum += pct
        if (isPassingScore(score, def.passScore)) gadcPassCells++
      }
      const app = row.app[def.examKey]
      if (app?.state === 'taken') {
        appCells++
        appPctSum += app.scorePct
        if (app.passed) appPassCells++
      }
    }
  }

  return {
    guards: rows.length,
    encodedComplete,
    gadcAvgPct: gadcEncodedCells ? Math.round(gadcPctSum / gadcEncodedCells) : null,
    gadcPassRate: gadcEncodedCells ? Math.round((gadcPassCells / gadcEncodedCells) * 100) : null,
    gadcEncodedCells,
    appTakenGuards,
    appAvgPct: appCells ? Math.round(appPctSum / appCells) : null,
    appPassRate: appCells ? Math.round((appPassCells / appCells) * 100) : null,
    gapGuards,
    noAccountGuards,
  }
}

/** Group rows by supervisor, keeping the mockup's per-group counters. */
/**
 * @param supervisedStoreCounts stores each supervisor is assigned on the
 *   masterlist, keyed by supervisor id. Reported alongside the stores actually
 *   represented here ("18 of 20 stores") so the figure lines up with the
 *   Manpower tab AND reveals stores with nobody to examine.
 */
export function groupBySupervisor(
  rows: ExamGuardRow[],
  defs: ClientExamDef[],
  supervisedStoreCounts?: Record<string, number>,
): ExamSupervisorGroup[] {
  const byId = new Map<string, ExamGuardRow[]>()
  for (const row of rows) {
    const key = row.supervisorId ?? '__unassigned__'
    const bucket = byId.get(key)
    if (bucket) bucket.push(row)
    else byId.set(key, [row])
  }

  const groups: ExamSupervisorGroup[] = []
  for (const [key, groupRows] of byId) {
    const sorted = [...groupRows].sort(
      (a, b) => a.storeLabel.localeCompare(b.storeLabel) || a.fullName.localeCompare(b.fullName),
    )
    groups.push({
      supervisorId: key === '__unassigned__' ? null : key,
      supervisorName: sorted[0]?.supervisorName ?? 'Unassigned',
      rows: sorted,
      // The supervisor's OWN stores — the guards' assigned postings, not every
      // store a reliever passed through (relievers cross SA boundaries, which
      // would inflate one supervisor's count with another's stores).
      storeCount: new Set(sorted.map((r) => r.detachmentName ?? r.storeLabel)).size,
      supervisedStoreCount: supervisedStoreCounts?.[key] ?? null,
      encodedComplete: sorted.filter((r) => isFullyEncoded(r, defs)).length,
      appTaken: sorted.filter((r) => appTakenThisQuarter(r, defs)).length,
    })
  }

  // Unassigned last, everyone else alphabetically — matches the sheet's order.
  return groups.sort((a, b) => {
    if (!a.supervisorId !== !b.supervisorId) return a.supervisorId ? -1 : 1
    return a.supervisorName.localeCompare(b.supervisorName)
  })
}

/** Validation shared by the inline cell editor and the server action. */
export function validateScoreInput(
  raw: string,
  def: ClientExamDef,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: null }
  if (!/^\d{1,4}$/.test(trimmed)) return { ok: false, error: 'Whole numbers only.' }
  const value = Number(trimmed)
  if (def.maxScore !== null && value > def.maxScore) {
    return { ok: false, error: `Max is ${def.maxScore}.` }
  }
  return { ok: true, value }
}
