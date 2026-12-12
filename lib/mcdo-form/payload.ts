// Build the answers for one McDo form response (spec §4, D9, D19, D20; plan Task 4). Microsoft stores
// whatever is posted (docs/agent-guide/mcdo-form-sender.md), so this is the only guard: unless exactly
// the 17 expected questions carry non-empty values and every choice answer is a byte-exact member of
// the LIVE question's choices, the result is a hold and nothing is ever posted.
// Pure: never reads the clock (`todayPht` is an input) and never logs answer text.
import { createHash } from 'node:crypto'
import { phtDateOf } from '@/lib/datetime/pht'
import {
  colourChoice,
  findLiveChoice,
  typeQuestion,
  type QuestionKey,
  type ResolvedQuestions,
} from './definition'
import type { IncidentPht } from './incident-time'
import { parseCellDay } from './import/reduce-workbook'
import { defaultStatus } from './status'
import type { Answer, FormQuestion, HoldReason, McdoColour, McdoStatus } from './types'

/** Microsoft's per-answer limit for a text question. */
export const MAX_ANSWER_CHARS = 4000

/** Question count of one response: 22 questions minus the 2 untaken PC and 3 untaken TYPE branches. */
export const ANSWERED_QUESTIONS = 17

export type PayloadStore = {
  /** `mcdo_stores.region`: NORTH | SOUTH | VISMIN. */
  region: string | null
  /** `mcdo_stores.pc` without the "PC " prefix (e.g. "ARIES"). */
  pc: string | null
  storeCode: string | null
  storeName: string | null
  rgmName: string | null
  /** `mcdo_stores.closed_at`; a store closed before the incident day is held. */
  closedAtIso: string | null
}

export type PayloadInput = {
  /** coalesce(`guard_uirs.filed_at`, `guard_uirs.created_at`), the guard's real Submit time: DATE REPORTED is its PHT day. */
  filedAtIso: string
  incident: IncidentPht
  /** Today's PHT day, "YYYY-MM-DD" (input, so the status rule is testable). */
  todayPht: string
  /** The UIR's linked McDo store; null = no link. */
  store: PayloadStore | null
  /** The hold for a missing store: a roving post's unpicked report is `no_roving_pick`; default `no_store_link`. */
  noStoreHold?: 'no_store_link' | 'no_roving_pick'
  mcdoColour: McdoColour
  mcdoType: string
  texts: {
    who: string | null
    what: string | null
    where: string | null
    why: string | null
    how: string | null
  }
  guardFullName: string
  status:
    | { source: 'sa'; value: McdoStatus }
    | { source: 'rule'; ongoing: boolean; caseClosed: boolean; isUpdate: boolean; chainOpenUntil: string | null }
}

export type BuiltAnswers =
  | { ok: true; answers: Answer[]; snapshot: Record<string, string>; hash: string }
  | { ok: false; holds: HoldReason[] }

type Region = 'NORTH' | 'SOUTH' | 'VISMIN'
const REGIONS: Record<Region, { rroChoice: string; pcKey: QuestionKey }> = {
  NORTH: { rroChoice: 'North RRO', pcKey: 'pcNorth' },
  SOUTH: { rroChoice: 'South RRO', pcKey: 'pcSouth' },
  VISMIN: { rroChoice: 'VisMin+ RRO', pcKey: 'pcVismin' },
}

/**
 * PC labels McDo's form does not offer, mapped to the form label our staff filed them under by hand in McDo's workbook.
 * Keyed by region, then the store's own PC (upper case, no "PC " prefix). Owner decision 2026-11-17. Workbook evidence:
 * NORTH FLENN was filed as PC ERIC on 888 of 914 rows, NORTH JEQ as PC ARIES on 592 of 620.
 * Only used when the store's own `PC <pc>` is NOT a live choice of the region's question; the target must be live too, else
 * the row stays held (`pc_not_in_form`). Never guess: add a pair only on an owner decision.
 */
export const PC_FORM_ALIASES: Partial<Record<Region, Record<string, string>>> = {
  NORTH: { FLENN: 'ERIC', JEQ: 'ARIES' },
}

/**
 * The live PC choice for a store: its own `PC <pc>` first, then the documented alias; null when neither is on the form.
 * The single rule for the PC answer (classify, sender re-check and the test-send preview all go through buildAnswers).
 */
export function resolvePcChoice(region: Region, pc: string, question: FormQuestion): string | null {
  const own = findLiveChoice(question, `PC ${clean(pc)}`)
  if (own) return own
  const alias = PC_FORM_ALIASES[region]?.[clean(pc).toUpperCase()]
  return alias ? findLiveChoice(question, `PC ${alias}`) : null
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

const blank = (s: string | null | undefined): boolean => !s || s.trim() === ''
const clean = (s: string | null | undefined): string => (s ?? '').trim()
const orNA = (s: string | null | undefined): string => (blank(s) ? 'N/A' : clean(s))

/** "2026-11-03" → "November 3, 2026" (string maths: no Date, so no host-zone effect). */
function longDate(day: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!m) return null
  const month = MONTHS[Number(m[2]) - 1]
  if (!month) return null
  return `${month} ${Number(m[3])}, ${m[1]}`
}

/**
 * True only when the whole prose is one calendar date equal to `day` ("Nov. 17, 2026", "11/17/2026", "2026-11-17", "17 November 2026",
 * trailing punctuation allowed): the form already shows the day, so repeating it adds nothing. A time or any other word keeps it.
 */
function restatesDay(prose: string, day: string): boolean {
  const s = prose.replace(/\s+/g, ' ').trim().replace(/[.,;:]+$/, '')
  const dateOnly =
    /^\d{4}-\d{1,2}-\d{1,2}$/.test(s) ||
    /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(s) ||
    /^[A-Za-z]{3,9}\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4}$/.test(s) ||
    /^\d{1,2}(?:st|nd|rd|th)? [A-Za-z]{3,9}\.?,? \d{4}$/.test(s)
  return dateOnly && parseCellDay(s) === day
}

function whenAnswer(incident: IncidentPht): string | null {
  const date = longDate(incident.day)
  if (!date) return null
  let out = date
  if (incident.time) out += ` ${incident.time}`
  if (incident.whenProse && !restatesDay(incident.whenProse, incident.day)) out += ` — ${incident.whenProse}`
  return out
}

export function buildAnswers(input: PayloadInput, q: ResolvedQuestions): BuiltAnswers {
  const { store, incident } = input
  if (!store) return { ok: false, holds: [input.noStoreHold ?? 'no_store_link'] }

  const holds: HoldReason[] = []
  const add = (h: HoldReason) => {
    if (!holds.includes(h)) holds.push(h)
  }

  const region = clean(store.region).toUpperCase()
  const regionInfo = region in REGIONS ? REGIONS[region as Region] : null
  if (!regionInfo || blank(store.pc) || blank(store.storeCode) || blank(store.storeName) || blank(store.rgmName)) {
    add('store_incomplete')
  }

  let pcChoice: string | null = null
  if (regionInfo && !blank(store.pc)) {
    pcChoice = resolvePcChoice(region as Region, clean(store.pc), q[regionInfo.pcKey])
    if (!pcChoice) add('pc_not_in_form')
  }

  if (incident.suspect) add('incident_time_suspect')
  if (store.closedAtIso && incident.day && phtDateOf(store.closedAtIso) < incident.day) add('store_closed')

  const colourText = colourChoice(q, input.mcdoColour)
  const typeText = typeQuestion(q, input.mcdoColour).choices.includes(input.mcdoType) ? input.mcdoType : null
  if (!colourText || !typeText) add('form_changed')

  const status: McdoStatus =
    input.status.source === 'sa'
      ? input.status.value
      : defaultStatus({
          incidentDay: incident.day,
          todayPht: input.todayPht,
          ongoing: input.status.ongoing,
          caseClosed: input.status.caseClosed,
          isUpdate: input.status.isUpdate,
          chainOpenUntil: input.status.chainOpenUntil,
        })

  const filedDay = input.filedAtIso ? phtDateOf(input.filedAtIso) : ''
  const reportedBy = clean(input.guardFullName).replace(/\s+/g, ' ')

  // [key, value|null, isChoice] in the form's own order. Untaken branch questions are not listed.
  const entries: Array<[QuestionKey, string | null, boolean]> = [
    ['dateReported', /^\d{4}-\d{2}-\d{2}$/.test(filedDay) ? filedDay : null, false],
    ['rro', regionInfo ? findLiveChoice(q.rro, regionInfo.rroChoice) : null, true],
    [regionInfo?.pcKey ?? 'pcNorth', pcChoice, true],
    ['storeNumber', blank(store.storeCode) ? null : clean(store.storeCode), false],
    ['storeName', blank(store.storeName) ? null : clean(store.storeName), false],
    ['colour', colourText, true],
    [`type${input.mcdoColour[0].toUpperCase()}${input.mcdoColour.slice(1)}` as QuestionKey, typeText, true],
    ['who', orNA(input.texts.who), false],
    ['when', whenAnswer(incident), false],
    ['where', orNA(input.texts.where), false],
    ['why', orNA(input.texts.why), false],
    ['what', orNA(input.texts.what), false],
    ['how', orNA(input.texts.how), false],
    ['rgm', blank(store.rgmName) ? null : clean(store.rgmName), false],
    ['agency', findLiveChoice(q.agency, 'EAGLEWATCH'), true],
    ['reportedBy', reportedBy ? `SG ${reportedBy}` : null, false],
    ['status', findLiveChoice(q.status, status), true],
  ]

  if (entries.some(([, v, isChoice]) => !isChoice && v !== null && v.length > MAX_ANSWER_CHARS)) add('too_long')

  if (holds.length > 0) return { ok: false, holds }

  // D20 final gate: exactly 17 distinct questions, all non-empty, every choice byte-exact live text.
  const distinct = new Set(entries.map(([k]) => k))
  const complete =
    entries.length === ANSWERED_QUESTIONS &&
    distinct.size === ANSWERED_QUESTIONS &&
    entries.every(([key, value, isChoice]) => {
      if (value === null || value === '') return false
      return !isChoice || q[key].choices.includes(value)
    })
  if (!complete) return { ok: false, holds: ['incomplete_answers'] }

  const answers: Answer[] = []
  const snapshot: Record<string, string> = {}
  for (const [key, value] of entries) {
    answers.push({ questionId: q[key].id, answer1: value as string })
    snapshot[q[key].title] = value as string
  }
  const hash = createHash('sha256').update(JSON.stringify(answers)).digest('hex')
  return { ok: true, answers, snapshot, hash }
}
