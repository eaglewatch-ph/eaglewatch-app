// Why a given employee has no training enrollment.
//
// Enrollment is resolved in two places — a throttled sync on any dashboard
// load, and the 09:00 nightly stuck sweep — and BOTH skip employees with no
// linked auth user (planEnrollmentBackfill's reachability rule): enrolling
// someone who can never sign in only creates a row that ages into a
// notification nobody can action.
//
// PURE so the ordering below is pinned by a test rather than by whichever
// branch a JSX author happened to write first.

export type EnrollmentGap =
  /** Has enrollments; `syncedAt` is when they were last re-resolved. */
  | { kind: 'enrolled'; syncedAt: string | null }
  /** No linked auth user — the dominant reason, and the only actionable one. */
  | { kind: 'no_account' }
  /** Reachable, but enrollment has never been resolved for them. */
  | { kind: 'never_synced' }
  /** Reachable and resolved: no curriculum targets them. */
  | { kind: 'not_targeted'; syncedAt: string }

export function describeEnrollmentGap(input: {
  isEnrolled: boolean
  hasAccount: boolean
  syncedAt?: string | null
}): EnrollmentGap {
  const syncedAt = input.syncedAt ?? null
  if (input.isEnrolled) return { kind: 'enrolled', syncedAt }

  // Account check comes FIRST and outranks the sync stamp. An unreachable
  // employee can carry a stamp (the sweep records that it considered them)
  // while still being skipped — reporting "no track targets them" there would
  // send HR to the curriculum settings to fix something that is not broken.
  if (!input.hasAccount) return { kind: 'no_account' }
  if (!syncedAt) return { kind: 'never_synced' }
  return { kind: 'not_targeted', syncedAt }
}
