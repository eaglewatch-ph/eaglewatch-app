// Resolve McDo's live form questions by title, fingerprint the definition, and read colour/type
// choices (plan Task 4; docs/agent-guide/mcdo-form-sender.md). Choice texts are NEVER rewritten:
// what we send is the live text, byte-exact (trailing spaces and double spaces included).
import { createHash } from 'node:crypto'
import { MCDO_COLOURS, type FormDefinition, type FormQuestion, type McdoColour } from './types'

export const QUESTION_KEYS = [
  'dateReported',
  'rro',
  'pcNorth',
  'pcSouth',
  'pcVismin',
  'storeNumber',
  'storeName',
  'colour',
  'typeBlue',
  'typeRed',
  'typeOrange',
  'typeGreen',
  'who',
  'when',
  'where',
  'why',
  'what',
  'how',
  'rgm',
  'agency',
  'reportedBy',
  'status',
] as const

export type QuestionKey = (typeof QUESTION_KEYS)[number]

/** The live titles of McDo's form. The double space in the RED title is McDo's, not a typo here. */
export const QUESTION_TITLES: Record<QuestionKey, string> = {
  dateReported: 'DATE REPORTED',
  rro: 'Restaurant Regional Organization',
  pcNorth: 'NORTH RRO PROFIT CENTER',
  pcSouth: 'SOUTH RRO PROFIT CENTER',
  pcVismin: 'VISMIN+ RRO PROFIT CENTER',
  storeNumber: 'STORE NUMBER',
  storeName: 'STORE NAME',
  colour: 'COLOR CODE OF THE INCIDENT',
  typeBlue: 'TYPE OF CODE BLUE SECURITY INCIDENTS (HIGHLY CRITICAL)',
  typeRed: 'TYPE OF CODE RED SECURITY/SAFETY  INCIDENTS (HIGH RISK)',
  typeOrange: 'TYPE OF CODE ORANGE SECURITY/ SAFETY INCIDENTS (MEDIUM RISK)',
  typeGreen: 'TYPE OF CODE GREEN UIR (LOW RISK)',
  who: 'Who are the persons involved or Sino ang mga kasangkot?',
  when: 'When did it happened or Kailan nangyari ang insidente?',
  where: 'Where did it happen or Saan nangyari ang insidente',
  why: 'Why did it happen or bakit nangyari ang insidente',
  what: 'What happened or bakit nangyari?',
  how: 'How did it happen or paano nangyari?',
  rgm: 'NAME OF THE RESTAURANT GENERAL MANAGER',
  agency: 'NAME OF THE STORE MANAGER OR SECURITY AGENCY REPORTING THIS INCIDENT',
  reportedBy: 'REPORTED BY: (RANK OR POSITION AND NAME)',
  status: 'STATUS OF INCIDENT',
}

/** Whitespace-collapse + case-fold: how titles and requested choices are compared. */
export function normalizeText(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

export type ResolvedQuestions = Record<QuestionKey, FormQuestion>

export function resolveQuestions(
  def: FormDefinition,
): { ok: true; q: ResolvedQuestions } | { ok: false; missing: QuestionKey[] } {
  const byTitle = new Map<string, FormQuestion>()
  for (const question of def.questions) {
    const key = normalizeText(question.title)
    if (!byTitle.has(key)) byTitle.set(key, question)
  }
  const found: Partial<ResolvedQuestions> = {}
  const missing: QuestionKey[] = []
  for (const key of QUESTION_KEYS) {
    const hit = byTitle.get(normalizeText(QUESTION_TITLES[key]))
    if (hit) found[key] = hit
    else missing.push(key)
  }
  if (missing.length > 0) return { ok: false, missing }
  return { ok: true, q: found as ResolvedQuestions }
}

/** The live choice whose whitespace-collapsed, case-folded text equals `wanted`'s; null when none. */
export function findLiveChoice(question: FormQuestion, wanted: string): string | null {
  const target = normalizeText(wanted)
  if (!target) return null
  return question.choices.find((c) => normalizeText(c) === target) ?? null
}

const TYPE_KEY: Record<McdoColour, QuestionKey> = {
  blue: 'typeBlue',
  red: 'typeRed',
  orange: 'typeOrange',
  green: 'typeGreen',
}

/** The TYPE question for a colour. */
export function typeQuestion(q: ResolvedQuestions, colour: McdoColour): FormQuestion {
  return q[TYPE_KEY[colour]]
}

/** Which TYPE question holds this exact (byte-for-byte) choice; null when none does. */
export function colourOfType(q: ResolvedQuestions, mcdoType: string): McdoColour | null {
  for (const colour of MCDO_COLOURS) {
    if (typeQuestion(q, colour).choices.includes(mcdoType)) return colour
  }
  return null
}

/** The live COLOR CODE choice starting `CODE <COLOUR>` (e.g. "CODE RED (HIGH RISK / …)"); null when absent. */
export function colourChoice(q: ResolvedQuestions, colour: McdoColour): string | null {
  const prefix = `code ${colour}`
  return (
    q.colour.choices.find((c) => {
      const t = normalizeText(c)
      return t === prefix || t.startsWith(`${prefix} `) || t.startsWith(`${prefix}(`)
    }) ?? null
  )
}

/** sha256 over every question and the form settings; independent of the input array order. */
export function definitionFingerprint(def: FormDefinition): string {
  const questions = [...def.questions]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((x) => ({
      id: x.id,
      title: x.title,
      type: x.type,
      required: x.required,
      order: x.order,
      choices: x.choices,
      branchInfo: x.branchInfo,
    }))
  const body = {
    questions,
    isAnonymous: def.isAnonymous,
    requiresUniqueResponse: def.requiresUniqueResponse,
    hasCaptcha: def.hasCaptcha,
    acceptingResponses: def.acceptingResponses,
    startDate: def.startDate,
    endDate: def.endDate,
  }
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')
}
