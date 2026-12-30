// lib/dar-scope.ts
//
// Auth gate + helpers for the PR 3 DC portal + supervisor-side save actions.
// Parallels lib/dtr-scope.ts but for DAR's (det, work_date)-scoped coverage
// table. Returns the role discriminator so audit metadata can record exact
// authority used (primary supervisor vs covering supervisor vs admin).

import { cache } from 'react'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireSupervisorOrAdmin, type SupervisorPortalAccess } from '@/lib/auth'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { SupabaseClient } from '@supabase/supabase-js'

export type DarRole = 'admin' | 'supervisor' | 'covering_supervisor'

export type DarScopeAccess = {
  userId: string
  employeeId: string | null
  role: DarRole
}

/**
 * Core covering-supervisor lookup, shared by requireSupervisorCoverageOrAdmin
 * (redirects on denial) and hasSupervisorCoverage (returns boolean, for
 * callers that render their own "access denied" UI instead).
 */
async function isCoveringSupervisor(
  supabase: SupabaseClient,
  detachmentId: string,
  workDate: string,
  userId: string,
): Promise<boolean> {
  // No exclusion constraint stops two unrevoked coverage windows for the
  // same employee+detachment from overlapping workDate (grantCoverage is a
  // bare INSERT) — so this can legitimately match more than one row.
  // .maybeSingle() would throw PGRST116 on that overlap; fetch as an array
  // instead and admit the user if ANY matching row covers them.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('dar_supervisor_coverage')
    .select('id, covering_employee_id, covering_from, covering_until, revoked_at, employees!covering_employee_id(user_id, linked_user_ids)')
    .eq('detachment_id', detachmentId)
    .is('revoked_at', null)
    .lte('covering_from', workDate)
    .gte('covering_until', workDate)
    .limit(5)
  if (error) {
    throw new Error(`dar-scope: coverage lookup failed: ${error.message}`)
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (data ?? []) as any[]
  return rows.some((row) => {
    const covEmp = row?.employees
    return !!covEmp && (
      covEmp.user_id === userId
      || (Array.isArray(covEmp.linked_user_ids) && covEmp.linked_user_ids.includes(userId))
    )
  })
}

/**
 * Gate the DC portal route + supervisor-side save actions. Returns the role
 * that authorized the access for audit-log purposes; redirects to the portal
 * with an error param when the user has no DAR authority for this (det, date).
 *
 * Cached per-request via React.cache(), matching requireSupervisorOrAdmin's
 * pattern, so the sidebar + page-level checks share one DB lookup.
 */
export const requireSupervisorCoverageOrAdmin = cache(async (
  detachmentId: string,
  workDate: string,
): Promise<DarScopeAccess> => {
  const access = await requireSupervisorOrAdmin()
  if (access.isAdmin) {
    return { userId: access.userId, employeeId: access.employeeId, role: 'admin' }
  }
  if (access.detachmentIds.includes(detachmentId)) {
    return { userId: access.userId, employeeId: access.employeeId, role: 'supervisor' }
  }
  const supabase = await createClient()
  if (await isCoveringSupervisor(supabase, detachmentId, workDate, access.userId)) {
    return { userId: access.userId, employeeId: access.employeeId, role: 'covering_supervisor' }
  }
  // No DAR authority for this (detachment, work_date).
  redirect('/dashboard/supervisors-portal?error=no_dar_access')
})

/**
 * Non-redirecting coverage check for callers that want to render their own
 * "access denied" UI instead of the DAR-portal redirect above (the Post
 * Inspections portal precedent — same coverage authority, different denial
 * UX). Returns true for admin, primary supervisor, or an active
 * covering_supervisor window on (detachmentId, workDate); false otherwise.
 * A genuine DB error still throws (not swallowed into "false").
 * React-cache()'d per (detachmentId, workDate), same as
 * requireSupervisorCoverageOrAdmin, so repeated calls in one request are cheap.
 */
export const hasSupervisorCoverage = cache(async (
  detachmentId: string,
  workDate: string,
): Promise<boolean> => {
  const access = await requireSupervisorOrAdmin()
  if (access.isAdmin || access.detachmentIds.includes(detachmentId)) return true
  const supabase = await createClient()
  return isCoveringSupervisor(supabase, detachmentId, workDate, access.userId)
})

/**
 * Returns the set of detachment IDs the user can file DAR for on workDate.
 * - admin: returns null (no restriction)
 * - supervisor/coverage: returns the explicit union
 */
export async function getDarEditableDetachmentIds(
  supabase: SupabaseClient,
  userId: string,
  workDate: string,
  isAdmin: boolean,
): Promise<string[] | null> {
  if (isAdmin) return null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: sup } = await (supabase as any)
    .from('detachment_supervisors')
    .select('detachment_id, employees!employee_id(user_id, linked_user_ids)')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: cov } = await (supabase as any)
    .from('dar_supervisor_coverage')
    .select('detachment_id, employees!covering_employee_id(user_id, linked_user_ids)')
    .is('revoked_at', null)
    .lte('covering_from', workDate)
    .gte('covering_until', workDate)
  const out = new Set<string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of ((sup ?? []) as any[])) {
    const e = r.employees
    if (!e) continue
    if (e.user_id === userId || (Array.isArray(e.linked_user_ids) && e.linked_user_ids.includes(userId))) {
      if (r.detachment_id) out.add(r.detachment_id)
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of ((cov ?? []) as any[])) {
    const e = r.employees
    if (!e) continue
    if (e.user_id === userId || (Array.isArray(e.linked_user_ids) && e.linked_user_ids.includes(userId))) {
      if (r.detachment_id) out.add(r.detachment_id)
    }
  }
  return Array.from(out)
}

type CoverageWithEmployee = {
  id: string
  detachment_id: string
  covering_employee_id: string
  covering_from: string
  covering_until: string
  revoked_at: string | null
  employees: { user_id: string | null; linked_user_ids: string[] | null } | null
}

/**
 * Dates (from `dates`) that fall inside a CLOSED payroll period of each
 * detachment's batch. Non-admin period lock, same columns as isPeriodClosed.
 */
async function closedDatesByDetachment(
  supabase: SupabaseClient,
  detachmentIds: string[],
  dates: string[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  if (detachmentIds.length === 0 || dates.length === 0) return out
  const from = dates.reduce((a, b) => (b < a ? b : a))
  const to = dates.reduce((a, b) => (b > a ? b : a))
  const dets = await selectAllInChunks<{ id: string; batch_id: string | null }>(detachmentIds, (chunk) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments').select('id, batch_id').in('id', chunk))
  const batchIds = [...new Set(dets.map((d) => d.batch_id).filter((x): x is string => !!x))]
  if (batchIds.length === 0) return out
  const periods = await selectAllInChunks<{ batch_id: string; start_date: string; end_date: string }>(batchIds, (chunk) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('payroll_periods')
      .select('batch_id, start_date, end_date, status')
      .in('batch_id', chunk).eq('status', 'closed')
      .lte('start_date', to).gte('end_date', from))
  for (const det of dets) {
    if (!det.batch_id) continue
    const mine = periods.filter((p) => p.batch_id === det.batch_id)
    if (mine.length === 0) continue
    const set = new Set<string>()
    for (const d of dates) if (mine.some((p) => d >= p.start_date && d <= p.end_date)) set.add(d)
    out.set(det.id, set)
  }
  return out
}

/**
 * Per-date "can amend this day's DAR" for DMC controls. Mirrors
 * requireSupervisorCoverageOrAdmin (admin -> all; primary supervisor -> all;
 * covering supervisor -> only their window) and, for non-admins, removes days in
 * a closed payroll period. The action re-checks every click - this only decides
 * which controls render. A failed read fails CLOSED (no controls), never throws,
 * and says so: `error` carries text the loaders fold into the DMC notice.
 *
 * `previewAs` is an admin's "See it as they do": the dates are judged as that officer (their own sites, their
 * coverage windows, the period lock). Ignored for a non-admin, so it can never widen anything.
 */
export const DAR_AMENDABLE_ERROR =
  "Couldn't check which DAR days you can change — the DAR buttons are hidden. Reload to try again."

export type DarAmendableResult = {
  byDetachment: Map<string, Set<string>>
  error: string | null
}

export async function darAmendableDates(
  supabase: SupabaseClient,
  args: { detachmentIds: string[]; dates: string[]; previewAs?: { detachmentIds: string[]; employeeIds: string[] } },
): Promise<DarAmendableResult> {
  const result = new Map<string, Set<string>>()
  if (args.detachmentIds.length === 0 || args.dates.length === 0) return { byDetachment: result, error: null }
  let access: SupervisorPortalAccess
  try { access = await requireSupervisorOrAdmin() } catch { return { byDetachment: result, error: null } }
  const previewAs = access.isAdmin ? args.previewAs : undefined
  if (access.isAdmin && !previewAs) {
    for (const id of args.detachmentIds) result.set(id, new Set(args.dates))
    return { byDetachment: result, error: null }
  }
  const from = args.dates.reduce((a, b) => (b < a ? b : a))
  const to = args.dates.reduce((a, b) => (b > a ? b : a))
  try {
    const ownIds = previewAs?.detachmentIds ?? access.detachmentIds
    for (const id of args.detachmentIds) if (ownIds.includes(id)) result.set(id, new Set(args.dates))
    // Coverage windows (same shape as isCoveringSupervisor), chunked for wide scopes.
    const rows = await selectAllInChunks<CoverageWithEmployee>(args.detachmentIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('dar_supervisor_coverage')
        .select('id, detachment_id, covering_employee_id, covering_from, covering_until, revoked_at, employees!covering_employee_id(user_id, linked_user_ids)')
        .in('detachment_id', chunk).is('revoked_at', null).lte('covering_from', to).gte('covering_until', from))
    for (const row of rows) {
      const e = row.employees
      const mine = previewAs
        ? previewAs.employeeIds.includes(row.covering_employee_id)
        : !!e && (e.user_id === access.userId || (Array.isArray(e.linked_user_ids) && e.linked_user_ids.includes(access.userId)))
      if (!mine) continue
      const set = result.get(row.detachment_id) ?? new Set<string>()
      for (const d of args.dates) if (d >= row.covering_from && d <= row.covering_until) set.add(d)
      result.set(row.detachment_id, set)
    }
    // Closed payroll periods block non-admins (period lock).
    const closed = await closedDatesByDetachment(supabase, [...result.keys()], args.dates)
    for (const [id, set] of result) for (const d of closed.get(id) ?? []) set.delete(d)
    return { byDetachment: result, error: null }
  } catch (e) {
    console.error('[dar-scope] amendable dates lookup failed', e)
    return { byDetachment: new Map(), error: DAR_AMENDABLE_ERROR }
  }
}
