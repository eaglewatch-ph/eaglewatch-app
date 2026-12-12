// lib/training/retro-gate.ts
// Pure, EDGE-SAFE retro-enforcement gate — the second, composable dimension on top
// of the onboarding gate (lib/training/gate.ts). NO `server-only`, no next/node imports.
// All interval math is delegated to lib/training/recert.ts (single source of truth).
import { effectiveDueAt, recertState } from '@/lib/training/recert'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

export type RetroMode = 'off' | 'soft' | 'hard'

export interface RetroModuleFact {
  completedAt: string                 // current completed cycle (ISO, non-null)
  intervalValue: number
  intervalUnit: 'months' | 'days'
}
export interface RetroCurriculumFact {
  curriculumId: string
  curriculumName: string
  enrollmentComplete: boolean
  enrollmentAssignedAt: string | null
  modules: RetroModuleFact[]          // required + recurring + currently-completed
}
export interface RetroGateInputs {
  mode: RetroMode
  employeeType: string | null
  employeeStatus: string | null
  graceDays: number
  enforced: RetroCurriculumFact[]     // exemptions already filtered out in SQL
  now: number
}
export interface RetroGateDecision {
  applies: boolean
  compliant: boolean
  locked: boolean
  showBanner: boolean
  reason: 'incomplete' | 'overdue' | null
  curriculumId: string | null
  curriculumName: string | null
  worstDueAt: string | null           // dueAt (overdue) or assigned_at (incomplete)
  graceEndsAt: string | null
}

const DAY_MS = 24 * 60 * 60 * 1000
const INERT: RetroGateDecision = {
  applies: false, compliant: true, locked: false, showBanner: false,
  reason: null, curriculumId: null, curriculumName: null, worstDueAt: null, graceEndsAt: null,
}

interface Finding {
  reason: 'incomplete' | 'overdue'
  curriculumId: string
  curriculumName: string
  anchorAt: string | null             // dueAt or assigned_at
  graceEnd: number | null             // ms; null ⇒ no anchor ⇒ never locks
}

export function evaluateRetroGate(inp: RetroGateInputs): RetroGateDecision {
  const terminal = (EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(inp.employeeStatus ?? '')
  if (inp.mode === 'off' || inp.employeeType !== 'guard' || terminal || inp.enforced.length === 0) {
    return INERT
  }

  const graceMs = Math.max(0, inp.graceDays) * DAY_MS
  const findings: Finding[] = []

  for (const c of inp.enforced) {
    if (!c.enrollmentComplete) {
      const ts = c.enrollmentAssignedAt ? Date.parse(c.enrollmentAssignedAt) : NaN
      findings.push({
        reason: 'incomplete', curriculumId: c.curriculumId, curriculumName: c.curriculumName,
        anchorAt: c.enrollmentAssignedAt,
        graceEnd: Number.isNaN(ts) ? null : ts + graceMs,
      })
    }
    for (const m of c.modules) {
      const dueAt = effectiveDueAt(m.completedAt, m.intervalValue, m.intervalUnit)
      if (recertState(dueAt, inp.now) === 'overdue') {
        findings.push({
          reason: 'overdue', curriculumId: c.curriculumId, curriculumName: c.curriculumName,
          anchorAt: dueAt, graceEnd: Date.parse(dueAt) + graceMs,
        })
      }
    }
  }

  if (findings.length === 0) return INERT

  const past = findings.filter((f) => f.graceEnd !== null && inp.now > f.graceEnd)
  const pool = past.length ? past : findings
  const binding = [...pool].sort((a, b) => (a.graceEnd ?? Infinity) - (b.graceEnd ?? Infinity))[0]

  const locked = inp.mode === 'hard' && past.length > 0
  const showBanner = !locked
  return {
    applies: true,
    compliant: false,
    locked,
    showBanner,
    reason: binding.reason,
    curriculumId: binding.curriculumId,
    curriculumName: binding.curriculumName,
    worstDueAt: binding.anchorAt,
    graceEndsAt: binding.graceEnd !== null ? new Date(binding.graceEnd).toISOString() : null,
  }
}

// --- assignment-time advisory warning (spec: training-assignment-gate) ---
// Pure shaping of a RetroGateDecision into filing-time warning data. The
// decision doesn't carry the mode, so it's passed alongside; 'off' → null.
export interface AssignmentTrainingWarning {
  reason: 'incomplete' | 'overdue'
  severity: 'in_grace' | 'past_grace'
  curriculumId: string | null
  curriculumName: string | null
  worstDueAt: string | null
  graceEndsAt: string | null
  mode: 'soft' | 'hard'
}

export function summarizeAssignmentWarning(
  d: RetroGateDecision,
  mode: RetroMode,
  now: number,
): AssignmentTrainingWarning | null {
  if (mode === 'off') return null
  if (!d.applies || d.compliant || d.reason === null) return null
  const graceMs = d.graceEndsAt ? Date.parse(d.graceEndsAt) : NaN
  const pastGrace = Number.isFinite(graceMs) && now > graceMs
  return {
    reason: d.reason,
    severity: pastGrace ? 'past_grace' : 'in_grace',
    curriculumId: d.curriculumId,
    curriculumName: d.curriculumName,
    worstDueAt: d.worstDueAt,
    graceEndsAt: d.graceEndsAt,
    mode,
  }
}

// --- middleware ⇄ RSC header serialization: reason|name(uri)|worstDueAt|graceEndsAt ---
export function encodeRetro(d: RetroGateDecision): string {
  return `${d.reason ?? ''}|${encodeURIComponent(d.curriculumName ?? '')}|${d.worstDueAt ?? ''}|${d.graceEndsAt ?? ''}`
}
export interface DecodedRetro {
  reason: 'incomplete' | 'overdue'
  curriculumName: string | null
  worstDueAt: string | null
  graceEndsAt: string | null
}
export function decodeRetro(s: string | null | undefined): DecodedRetro | null {
  if (!s) return null
  const [reason, name, due, grace] = s.split('|')
  if (reason !== 'incomplete' && reason !== 'overdue') return null
  return {
    reason,
    curriculumName: name ? decodeURIComponent(name) : null,
    worstDueAt: due || null,
    graceEndsAt: grace || null,
  }
}

/**
 * Whole days until the grace window closes (ceil), or null with no grace date.
 * Computed ONCE on the server and handed to RetroGateBanner as a number: the
 * banner used to read Date.now() while rendering, so the server HTML and a
 * phone with a skewed clock (or a render straddling the boundary) could
 * disagree on the day count — and on red-vs-amber at zero — which is a
 * hydration mismatch. Mirrors how the onboarding gate ships `daysRemaining`.
 */
export function retroDaysLeft(graceEndsAt: string | null, now: number): number | null {
  if (!graceEndsAt) return null
  const end = Date.parse(graceEndsAt)
  if (Number.isNaN(end)) return null
  return Math.ceil((end - now) / DAY_MS)
}

// --- RPC jsonb → RetroGateInputs ---
export interface RetroJson {
  mode?: string
  grace_days?: number
  curricula?: {
    curriculum_id: string
    curriculum_name?: string
    enrollment_complete: boolean
    enrollment_assigned_at: string | null
    modules: { completed_at: string | null; interval_value: number | null; interval_unit: string | null }[]
  }[]
}
export function toRetroInputs(
  retro: RetroJson | null | undefined,
  employeeType: string | null,
  employeeStatus: string | null,
  now: number,
): RetroGateInputs {
  const raw = retro?.mode ?? 'off'
  const mode: RetroMode = raw === 'off' || raw === 'soft' || raw === 'hard' ? raw : 'off'
  const enforced: RetroCurriculumFact[] = (retro?.curricula ?? []).map((c) => ({
    curriculumId: c.curriculum_id,
    curriculumName: c.curriculum_name ?? '',
    enrollmentComplete: Boolean(c.enrollment_complete),
    enrollmentAssignedAt: c.enrollment_assigned_at ?? null,
    modules: (c.modules ?? [])
      .filter((m): m is { completed_at: string; interval_value: number; interval_unit: 'months' | 'days' } =>
        Boolean(m.completed_at) && Boolean(m.interval_value) && (m.interval_unit === 'months' || m.interval_unit === 'days'))
      .map((m) => ({ completedAt: m.completed_at, intervalValue: m.interval_value, intervalUnit: m.interval_unit })),
  }))
  return { mode, employeeType, employeeStatus, graceDays: retro?.grace_days ?? 14, enforced, now }
}
