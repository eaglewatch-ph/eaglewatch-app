// Pure, EDGE-SAFE gate logic — the single source of truth for the LMS
// completion gate. Imported by middleware (edge runtime) and by server readers
// alike. DO NOT add `import 'server-only'`, `next/headers`, or any node-only
// import here — it must run in the edge middleware bundle.

export type GateMode = 'off' | 'soft' | 'hard'

export interface GateInputs {
  mode: GateMode
  employeeType: string | null          // 'guard' | 'supervisor' | 'sa' | null
  employeeStatus: string | null        // employees.status
  defaultEnrollmentStatus: string | null // 'in_progress' | 'complete' | other | null
  defaultEnrollmentAssignedAt: string | null // ISO timestamp or null
  hasPublishedRequired: boolean        // any published+required module in default curriculum?
  softDeadlineDays: number
  now: number                          // Date.now() — injected for testability
}

export interface GateDecision {
  applies: boolean        // gate is live for this user at all
  complete: boolean       // default curriculum done
  locked: boolean         // HARD: redirect non-allowlisted /dashboard → /dashboard/training
  showBanner: boolean     // SOFT or HARD: render the nudge banner
  deadlinePassed: boolean
  daysRemaining: number | null
}

// In-process onboarding guards — the only cohort the HARD lock applies to (D3).
export const HARD_COHORT = ['new_guard', 'for_interview', 'for_ojt'] as const
// Deployed guards — soft nudges only in v1 (retro hard lock = Phase-2).
export const SOFT_EXTRA = ['on_duty', 'borrowed'] as const

const DAY_MS = 24 * 60 * 60 * 1000

const INERT: GateDecision = {
  applies: false, complete: true, locked: false,
  showBanner: false, deadlinePassed: false, daysRemaining: null,
}

export function evaluateGate(inp: GateInputs): GateDecision {
  // 1. Inert cases → all-false (cannot lock or nag anyone).
  if (inp.mode === 'off' || inp.employeeType !== 'guard' || !inp.hasPublishedRequired) {
    return INERT
  }

  // 2. Completeness keys on the default curriculum's enrollment status.
  const complete = inp.defaultEnrollmentStatus === 'complete'

  // 3. Cohorts.
  const status = inp.employeeStatus ?? ''
  const inHardCohort = (HARD_COHORT as readonly string[]).includes(status)
  const inSoftCohort = inHardCohort || (SOFT_EXTRA as readonly string[]).includes(status)

  // 4. Lock only in-process guards, only in hard mode, only when incomplete.
  const locked = inp.mode === 'hard' && inHardCohort && !complete

  // 5. Banner for soft+hard cohort, incomplete (off already returned INERT above).
  const showBanner = inSoftCohort && !complete

  // 6. Deadline (banner copy only).
  let deadlinePassed = false
  let daysRemaining: number | null = null
  if (inp.defaultEnrollmentAssignedAt) {
    const assigned = Date.parse(inp.defaultEnrollmentAssignedAt)
    if (!Number.isNaN(assigned)) {
      const deadline = assigned + inp.softDeadlineDays * DAY_MS
      daysRemaining = Math.ceil((deadline - inp.now) / DAY_MS)
      deadlinePassed = inp.now > deadline
    }
  }

  // 7. Convenience flag for the header / landing override.
  const applies = locked || showBanner

  return { applies, complete, locked, showBanner, deadlinePassed, daysRemaining }
}

// Paths that are NEVER gated (no RPC, no redirect, no banner). Sound-off, DTR,
// arrival, UIR, settings, notifications, documents, and the training portal.
//
// The through-line is "duty surfaces and a guard's own records" — nagging
// someone about training while they are filing a sound-off or looking up their
// own licence expiry helps nobody and costs an RPC on every request.
const DUTY_SAFE_PREFIXES = [
  '/dashboard/training',                 // the gate target + portal
  '/dashboard/reports/guard',            // soundoff / arrival / uir
  '/dashboard/settings',                 // account / display / notification prefs
  '/dashboard/notifications',            // notification inbox
  '/dashboard/documents',                // the caller's own 201 file + renewals
  '/dashboard/moved',                    // pass-through identity check (#397); the gate applies where it sends them
]
export const isDutySafePath = (p: string): boolean =>
  DUTY_SAFE_PREFIXES.some((x) => p === x || p.startsWith(x + '/'))

// Compact plain-string serialization across the middleware → RSC header
// boundary: `${mode}|${daysRemaining ?? ''}|${deadlinePassed ? 1 : 0}`.
export function encodeGate(mode: GateMode, d: GateDecision): string {
  return `${mode}|${d.daysRemaining ?? ''}|${d.deadlinePassed ? 1 : 0}`
}

export interface DecodedGate {
  mode: GateMode
  daysRemaining: number | null
  deadlinePassed: boolean
}
export function decodeGate(s: string | null | undefined): DecodedGate | null {
  if (!s) return null
  const [mode, days, dl] = s.split('|')
  if (mode !== 'off' && mode !== 'soft' && mode !== 'hard') return null
  return {
    mode: mode as GateMode,
    daysRemaining: days === '' || days === undefined ? null : Number.parseInt(days, 10),
    deadlinePassed: dl === '1',
  }
}

// Shape of one row from the training_gate_inputs() RPC.
export interface GateInputsRow {
  gate_mode: string | null
  soft_deadline_days: number | null
  employee_type: string | null
  employee_status: string | null
  default_enrollment_status: string | null
  default_enrollment_assigned_at: string | null
  has_published_required: boolean | null
}

// Map the RPC row (snake_case) → GateInputs, injecting `now`. Defaults a
// missing/garbage row to a safe soft-but-inert shape (hasPublishedRequired=false).
export function toGateInputs(row: GateInputsRow | null | undefined, now: number): GateInputs {
  const raw = row?.gate_mode ?? 'soft'
  const mode: GateMode = raw === 'off' || raw === 'soft' || raw === 'hard' ? raw : 'soft'
  return {
    mode,
    employeeType: row?.employee_type ?? null,
    employeeStatus: row?.employee_status ?? null,
    defaultEnrollmentStatus: row?.default_enrollment_status ?? null,
    defaultEnrollmentAssignedAt: row?.default_enrollment_assigned_at ?? null,
    hasPublishedRequired: row?.has_published_required ?? false,
    softDeadlineDays: row?.soft_deadline_days ?? 14,
    now,
  }
}
