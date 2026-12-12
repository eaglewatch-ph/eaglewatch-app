import type { FitWeights, FitFactorKey } from './types'

export const DEFAULT_FIT_WEIGHTS: FitWeights = {
  distance: 0.35,
  commute: 0.10,
  discipline: 0.12,
  attendance: 0.12,
  tenure: 0.10,
  experience: 0.11,
  training: 0.10,
}

export const FACTOR_LABELS: Record<FitFactorKey, string> = {
  distance: 'Distance',
  commute: 'Commute',
  discipline: 'Discipline',
  attendance: 'Attendance',
  tenure: 'Tenure',
  experience: 'Prior industry',
  training: 'Training',
}

export const FACTORS: FitFactorKey[] = ['distance', 'commute', 'discipline', 'attendance', 'tenure', 'experience', 'training']

export function clampWeight(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.round(Math.min(1, Math.max(0, n)) * 100) / 100
}

export function parseFitWeights(value: string | null | undefined): FitWeights {
  if (!value) return { ...DEFAULT_FIT_WEIGHTS }
  let raw: unknown
  try {
    raw = JSON.parse(value)
  } catch {
    return { ...DEFAULT_FIT_WEIGHTS }
  }
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_FIT_WEIGHTS }
  const obj = raw as Record<string, unknown>
  const out = { ...DEFAULT_FIT_WEIGHTS }
  for (const k of FACTORS) {
    const v = obj[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = clampWeight(v)
  }
  return out
}

export function serializeFitWeights(w: FitWeights): string {
  return JSON.stringify({
    distance: clampWeight(w.distance),
    commute: clampWeight(w.commute),
    discipline: clampWeight(w.discipline),
    attendance: clampWeight(w.attendance),
    tenure: clampWeight(w.tenure),
    experience: clampWeight(w.experience),
    training: clampWeight(w.training),
  })
}
