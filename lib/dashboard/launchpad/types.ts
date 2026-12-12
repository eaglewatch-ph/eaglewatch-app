// lib/dashboard/launchpad/types.ts
//
// Type contracts for the Launchpad surface. Other Launchpad modules
// (access.ts, items.ts, the React components in components/dashboard/v3/)
// import from here — keep this file dependency-light.

import type { AdminClassification } from '@/lib/admin-rbac/sections'
// AdminClassification union, from Phase 1, includes:
//   'deployment' | 'discipline' | 'manhour' | 'accounting' |
//   'materials' | 'operations' | 'sa' | 'supervisor'

export type LaunchpadItemKind = 'modal' | 'jump' | 'view' | 'file'

export type AccessRequirement =
  | AdminClassification
  | 'super_admin'
  | null

export interface LaunchpadItem {
  /** Stable key for tests and config */
  key: string
  /** Display label */
  label: string
  /** Emoji or icon string */
  icon: string
  /** Destination href (jump/view/file items). Modal items use href = null. */
  href: string | null
  /** Tailwind border color class — e.g. 'border-blue-500' */
  borderClass: string
  /** Behavior kind — drives icon affordances + click handler */
  kind: LaunchpadItemKind
  /** Classification required to see this item. `null` = visible to all admins. `'super_admin'` = super_admin role only. */
  requires: AccessRequirement
  /** Section whose page gate also applies (e.g. 'reports-sa'): hidden unless `AdminAccess.viewableSections` lists it. */
  section?: string
  /** Subtitle string — used for tiles without live counts */
  subtitle?: string
  /** Key into LaunchpadCounts — used for tiles with live counts */
  countKey?: keyof LaunchpadCounts
}

export interface LaunchpadCounts {
  employees: number | null
  detachments: number | null
  saPayroll: number | null
  allowanceReview: number | null
  /** Daily Reports tile — augmentation reports needing admin action: pending
   *  review OR awaiting closeout (approved, end_date passed, not yet
   *  completed). Re-pointed from "submitted today" to the actionable backlog. */
  dailyReportsToday: number | null
  /** Manpower Deviation tile — pending review across all 3 streams (extensions/undertime/unmanned) for today (PHT). */
  deviationPendingToday: number | null
  /** DAR tile — total DAR entries for today (PHT, any status). */
  darTotalToday: number | null
  /** Supervisors Portal tile — distinct supervisors who filed a daily report in the last 7 days. */
  supervisorsActive: number | null
  /** DMC tile — payroll DMCs that have not yet been signed (signed_at IS NULL). */
  pendingDmcsThisPeriod: number | null
  /** Post Proposals tile — cross-site proposals submitted and awaiting admin review. */
  pendingPostProposals: number | null
}

export type EntityType = 'detachment' | 'guard_request' | 'employee'

export interface RecentEntry {
  type: EntityType
  id: string
  label: string
  /** Unix seconds */
  ts: number
}

/**
 * Shape of the admin-access object passed to every Launchpad render
 * component. Sourced from Phase 1's `getAdminAccess()` helper.
 *
 * Defined here (not in `lib/dashboard/auth.ts`) so the Launchpad's UI
 * components don't have to import server-only modules; matches by
 * structural type. Narrowed to match Phase 1's actual `AdminAccess`
 * return shape (see `lib/admin-rbac/access.ts`) — `roles` is an array,
 * super-admin status comes via `isSuperAdmin`, and `classifications` is
 * typed by the real union.
 */
export interface AdminAccess {
  roles: string[]
  isSuperAdmin: boolean
  classifications: AdminClassification[]
  /** Section keys whose pages this admin may open (server-resolved with canSeeSectionLink); gates items carrying `section`. */
  viewableSections?: readonly string[]
}
