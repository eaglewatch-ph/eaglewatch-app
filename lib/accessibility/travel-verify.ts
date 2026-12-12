// lib/accessibility/travel-verify.ts
//
// Grade resolution (admin -> claimed -> computed) and the ADVISORY verification
// classifier. Pure — no server deps.
//
// The classifier never changes a grade. It only labels the gap between what a
// guard claims and what the coordinates imply, and it is deliberately
// conservative: a flag requires a precise home geocode, because 677 of the
// ~2,000 assigned guards sit on a city-centroid ("approximate") pin and
// accusing someone on a centroid would be wrong.

import { bandIndex, formatMinutes, gradeForMinutes, type TravelGrade } from './travel-bands'

export type GradeSource = 'admin' | 'claimed' | 'computed' | 'none'

export type VerificationState =
  | 'admin_verified'  // an override is on file and still current
  | 'flagged'         // >= 2 bands apart AND the home geocode is precise
  | 'consistent'      // claim and computation agree within one band
  | 'computed_only'   // no claim; the computed grade is the value
  | 'unverifiable'    // claim exists but cannot be checked, or nothing at all

/** Geocode precisions we are willing to accuse someone on. */
export const PRECISE_PRECISIONS: ReadonlySet<string> = new Set(['rooftop', 'range'])

/** FNV-1a (32-bit). Deterministic, dependency-free, and client-safe — the
 *  fingerprint is written from a server action and re-derived in the loader,
 *  so it must not depend on node:crypto. */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Fingerprint of the inputs an Accept decision was made against. Stored in
 * `employees.travel_grade_admin_context`; a mismatch expires the override.
 */
export function addressFingerprint(
  detachmentId: string | null | undefined,
  street: string | null | undefined,
  barangay: string | null | undefined,
  city: string | null | undefined,
): string {
  const address = [street, barangay, city]
    .map((part) => (part ?? '').trim().toLowerCase())
    .join('|')
  return `${detachmentId ?? 'none'}:${fnv1a(address)}`
}

/** True when an override exists AND its stored fingerprint still matches. */
export function isOverrideCurrent(
  adminGrade: string | null | undefined,
  storedContext: string | null | undefined,
  currentFingerprint: string,
): boolean {
  if (!adminGrade) return false
  if (!storedContext) return false
  return storedContext === currentFingerprint
}

export type ResolveInput = {
  adminGrade: TravelGrade | string | null
  overrideCurrent: boolean
  claimedMinutes: number | null
  computedMinutes: number | null
}

export type ResolvedGrade = {
  grade: TravelGrade | null
  source: GradeSource
  /** Minutes behind the resolved grade; null for an admin override (a letter,
   *  not a duration) and for ungraded rows. Drives the median statistic. */
  minutes: number | null
}

/** Resolution order per spec: admin-verified -> claimed -> computed -> ungraded. */
export function resolveTravelGrade(input: ResolveInput): ResolvedGrade {
  if (input.overrideCurrent && input.adminGrade) {
    return { grade: input.adminGrade as TravelGrade, source: 'admin', minutes: null }
  }
  const claimed = gradeForMinutes(input.claimedMinutes)
  if (claimed) return { grade: claimed, source: 'claimed', minutes: input.claimedMinutes }

  const computed = gradeForMinutes(input.computedMinutes)
  if (computed) return { grade: computed, source: 'computed', minutes: input.computedMinutes }

  return { grade: null, source: 'none', minutes: null }
}

export type VerificationInput = {
  adminGrade: TravelGrade | string | null
  overrideCurrent: boolean
  homePrecision: string | null
  claimedMinutes: number | null
  computedMinutes: number | null
}

export type Verification = {
  state: VerificationState
  /** Human-readable reason, e.g. "claims 30m, est. 2h 30m". Empty when n/a. */
  detail: string
}

export function classifyVerification(input: VerificationInput): Verification {
  if (input.overrideCurrent && input.adminGrade) {
    return { state: 'admin_verified', detail: `accepted as ${input.adminGrade}` }
  }

  const claimedGrade = gradeForMinutes(input.claimedMinutes)
  const computedGrade = gradeForMinutes(input.computedMinutes)

  if (!claimedGrade) {
    return computedGrade
      ? { state: 'computed_only', detail: 'no self-reported time on file' }
      : { state: 'unverifiable', detail: 'no claim and no usable home geocode' }
  }

  if (!computedGrade) {
    return { state: 'unverifiable', detail: 'no usable home or detachment coordinates' }
  }

  if (!PRECISE_PRECISIONS.has(input.homePrecision ?? '')) {
    return {
      state: 'unverifiable',
      detail: `home geocode is ${input.homePrecision ?? 'missing'} — too coarse to verify`,
    }
  }

  const gap = Math.abs(bandIndex(claimedGrade) - bandIndex(computedGrade))
  if (gap >= 2) {
    return {
      state: 'flagged',
      detail: `claims ${formatMinutes(input.claimedMinutes)}, est. ${formatMinutes(input.computedMinutes)}`,
    }
  }
  return {
    state: 'consistent',
    detail: `claims ${formatMinutes(input.claimedMinutes)}, est. ${formatMinutes(input.computedMinutes)}`,
  }
}

/** A row is "verifiable" when the classifier actually reached a verdict — the
 *  denominator of the claim-vs-computed agreement statistic. */
export function isVerifiable(state: VerificationState): boolean {
  return state === 'consistent' || state === 'flagged'
}
