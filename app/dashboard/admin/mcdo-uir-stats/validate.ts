// Pure input checks for the McDo UIR Stats admin actions (plan Task 13). No imports from the server: the page client
// shares the limits so the form and the action refuse the same values.

export type PaceInput = {
  rampDay1: number
  rampDays2to4: number
  rampAfter: number
  /** PHT "HH:MM". */
  windowStart: string
  windowEnd: string
  newCapRun: number
  newCapDay: number
}

export const PACE_LIMITS = {
  rampMax: 2000,
  capRunMax: 50,
  capDayMax: 2000,
} as const

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n)

/** The first problem with a pace form, as a sentence for the admin; null when it is fine. */
export function paceProblem(p: PaceInput): string | null {
  for (const [label, v] of [
    ['Day 1 ramp', p.rampDay1],
    ['Days 2 to 4 ramp', p.rampDays2to4],
    ['Ramp after day 4', p.rampAfter],
  ] as const) {
    if (!isInt(v) || v < 0 || v > PACE_LIMITS.rampMax) return `${label} must be a whole number from 0 to ${PACE_LIMITS.rampMax}.`
  }
  if (!HHMM.test(p.windowStart) || !HHMM.test(p.windowEnd)) return 'Send window times must look like 07:00.'
  if (p.windowStart >= p.windowEnd) return 'The send window must start before it ends.'
  if (!isInt(p.newCapRun) || p.newCapRun < 1 || p.newCapRun > PACE_LIMITS.capRunMax) {
    return `New-report cap per run must be a whole number from 1 to ${PACE_LIMITS.capRunMax}.`
  }
  if (!isInt(p.newCapDay) || p.newCapDay < 1 || p.newCapDay > PACE_LIMITS.capDayMax) {
    return `New-report cap per day must be a whole number from 1 to ${PACE_LIMITS.capDayMax}.`
  }
  return null
}

/** Most reports one test send may cover (mirrors test-send.ts MAX_TEST_ROWS, which is server-only). */
export const MAX_TEST_ROWS_UI = 20
