// Pure, client-safe helpers for the bulk training-invite dialog (the guard
// account-provisioning drive). Server-only pieces live in
// bulk-invite-candidates.ts / invite-send.ts.

/** Bulk-generated fake addresses from the Glide import. createUser on one
 *  mints an orphan auth user nobody can ever sign into — they must never be
 *  emailed. Filtered in the candidate loader (mapped to null so the admin can
 *  type a real address), rejected in planBulkInvite (overrides), and refused
 *  server-side in sendTrainingInviteEmail (defense in depth). */
export const PLACEHOLDER_EMAIL_DOMAIN = '@eaglewatch.com.ph'

export function isPlaceholderEmail(email: string | null | undefined): boolean {
  return !!email && email.trim().toLowerCase().endsWith(PLACEHOLDER_EMAIL_DOMAIN)
}

/** Discipline / AWOL statuses hidden from the invite list by default —
 *  emailing "your training is ready" to a guard with an AWOL notice in the
 *  mail is a bad look. The dialog exposes a toggle to include them. */
export const INVITE_DISCIPLINE_STATUSES = [
  'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
  'suspended', 'under_investigation',
] as const

/** Which slice of the un-provisioned workforce the invite dialog is showing.
 *
 *  `assigned_track` is the default because it is the actionable one: it is the
 *  set of people a NON-DEFAULT curriculum (a roster position, a client, or a
 *  specific detachment) singles out — 135 people on 2026-08-17, including all
 *  122 supervisors the old in-process-only filter hid. `all_unprovisioned` is
 *  the full 1,344 and is deliberately opt-in. */
export const BULK_INVITE_COHORTS = ['assigned_track', 'in_process', 'all_unprovisioned'] as const
export type BulkInviteCohort = (typeof BULK_INVITE_COHORTS)[number]
export const BULK_INVITE_COHORT_DEFAULT: BulkInviteCohort = 'assigned_track'

export const BULK_INVITE_COHORT_LABELS: Record<BulkInviteCohort, string> = {
  assigned_track: 'Assigned a role or client track',
  in_process: 'New / in-process hires',
  all_unprovisioned: 'Everyone without an account',
}

export function isBulkInviteCohort(v: unknown): v is BulkInviteCohort {
  return typeof v === 'string' && (BULK_INVITE_COHORTS as readonly string[]).includes(v)
}

export type BulkInviteCounts = Record<BulkInviteCohort, number>

/** Client-side channel for opening the bulk-invite dialog from elsewhere ON the
 *  Training Dashboard, without a navigation.
 *
 *  The dialog also honours `?invite=<cohort>`, which is what EXTERNAL deep links
 *  (the employee profile's "no portal account" note) use. In-page shortcuts must
 *  not take that path: the page is force-dynamic, so changing the query re-runs
 *  its server load — including a full targeting-universe pass over ~2,000
 *  employees — purely to open a dialog that then fetches its own cohort anyway.
 *  The event skips straight to that one fetch. */
export const OPEN_BULK_INVITE_EVENT = 'training:open-bulk-invite'

/** The invite's database function (link_profile_via_training_invite) links a guard at once, and leaves a
 *  supervisor or SA record for an admin: the login exists, but it waits in Manage Users. */
export function needsAdminLink(employeeType: string | null | undefined): boolean {
  return employeeType === 'sa' || employeeType === 'supervisor'
}

/** Said next to such a person before anything is sent. */
export const ADMIN_LINK_NOTE = 'Link in Manage Users after they sign up'

export interface BulkCandidate {
  employeeId: string
  fullName: string
  guardCode: string | null
  /** null = no usable address (none on file, or a placeholder was stripped) */
  email: string | null
  status: string
  detachmentName: string | null
  clientName: string | null
  /** roster positions held — why this person is in the assigned_track cohort */
  positions: string[]
  /** names of the non-default curricula targeting them; empty for default-only */
  trackNames: string[]
  /** supervisor / SA: an admin still has to link the login after sign-up */
  adminLink: boolean
}

export interface BulkSelection {
  selected: boolean
  emailOverride?: string
}

export interface BulkPlan {
  valid: { employeeId: string; email: string }[]
  invalid: { employeeId: string; reason: 'invalid_email' | 'placeholder_email' }[]
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Why this address cannot be invited, or null when it can. */
export function inviteEmailProblem(email: string): 'invalid_email' | 'placeholder_email' | null {
  if (isPlaceholderEmail(email)) return 'placeholder_email'
  return EMAIL_RE.test(email) ? null : 'invalid_email'
}

export function planBulkInvite(
  candidates: BulkCandidate[],
  selections: Record<string, BulkSelection>,
): BulkPlan {
  const valid: BulkPlan['valid'] = []
  const invalid: BulkPlan['invalid'] = []
  for (const c of candidates) {
    const sel = selections[c.employeeId]
    if (!sel?.selected) continue
    const email = (sel.emailOverride ?? c.email ?? '').trim()
    const reason = inviteEmailProblem(email)
    if (reason) invalid.push({ employeeId: c.employeeId, reason })
    else valid.push({ employeeId: c.employeeId, email })
  }
  return { valid, invalid }
}

export interface CandidateFilter {
  search: string
  /** exact client name to match; NO_CLIENT matches candidates without one; '' = all */
  clientName: string
  includeDiscipline: boolean
  /** only guards with no usable address — the HR email-collection worklist */
  missingEmailOnly?: boolean
}

/** Sentinel option value for "candidates with no client". */
export const NO_CLIENT = '(no client)'

export function filterBulkCandidates(
  candidates: BulkCandidate[],
  f: CandidateFilter,
): BulkCandidate[] {
  const q = f.search.trim().toLowerCase()
  return candidates.filter((c) => {
    if (f.missingEmailOnly && c.email) return false
    if (!f.includeDiscipline && (INVITE_DISCIPLINE_STATUSES as readonly string[]).includes(c.status)) return false
    if (f.clientName) {
      if (f.clientName === NO_CLIENT ? c.clientName != null : c.clientName !== f.clientName) return false
    }
    if (q) {
      // Positions are searchable because they are the reason a person is in the
      // assigned_track cohort — "supervisor" has to find the 122 of them.
      const hay = `${c.fullName} ${c.email ?? ''} ${c.detachmentName ?? ''} ${c.positions.join(' ')}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

/** Per-call ceiling for sendBulkTrainingInvites: each target costs an
 *  invite-row insert + a paced Resend call (~1s), so an uncapped call with a
 *  1,200-guard drive selection would outlive the serverless function. The
 *  dialog batches under this cap and loops. (Lives here, not in the actions
 *  file — 'use server' modules may only export async functions.) */
export const BULK_INVITE_MAX_PER_CALL = 50

/** Split targets into sequential batches (the server action caps per-call size). */
export function chunkTargets<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
