export const APPRAISAL_CRITERIA = ['punctuality', 'appearance', 'conduct', 'reliability', 'teamwork'] as const
export type AppraisalCriterion = (typeof APPRAISAL_CRITERIA)[number]

export function averageCriteriaScore(scores: Record<string, number>): number | null {
  const vals = Object.values(scores).filter((v) => typeof v === 'number' && !Number.isNaN(v))
  if (vals.length === 0) return null
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100
}

export function validatePeriod(start: string, end: string): { ok: true } | { ok: false; error: string } {
  if (!start || !end) return { ok: false, error: 'Period start and end are required' }
  if (end < start) return { ok: false, error: 'Period end must be on or after start' }
  return { ok: true }
}
