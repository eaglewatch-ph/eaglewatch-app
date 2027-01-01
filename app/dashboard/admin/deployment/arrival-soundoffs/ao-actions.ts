// app/dashboard/admin/deployment/arrival-soundoffs/ao-actions.ts
'use server'

// Server action backing the "View AO" popup on the Arrival Sound-offs dashboard.
//
// Why a server action (not a browser-client fetch): the rest of this surface
// deliberately reads `guard_movement_reports` through the service-role client
// (page.tsx / read.ts) — a browser anon read could hit an RLS wall. More
// importantly, the filer + reviewer are stored as auth-user ids (`submitted_by`,
// `reviewer_id`), which resolve to display names via employees.user_id → profiles
// fallback (mirrors the borrowed / records resolvers) — that's a multi-query
// resolution best done server-side with the admin client. The earlier popup
// selected `supervisor_name` / `reviewer_name` columns that DON'T EXIST on the
// table, so PostgREST errored the whole select and every "View AO" failed.

import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { isSystemFiledAo } from '@/lib/movements/system-filed'

export type ArrivalAoDetails = {
  effective_date: string | null
  expected_return: string | null
  shift: string | null
  notes: string | null
  reviewer_notes: string | null
  review_status: string
  created_at: string
  /** Resolved display name of the filer (`submitted_by` auth user); null if unresolved. */
  supervisor_name: string | null
  reviewed_at: string | null
  /** Resolved display name of the reviewer (`reviewer_id` auth user); null until reviewed. */
  reviewer_name: string | null
  /** [X1] True for an order the system filed (roster import / stale-leave sweep): it has no paperwork, so the popup offers no View / Print. */
  systemFiled?: boolean
}

export type ArrivalAoResult =
  | { ok: true; data: ArrivalAoDetails }
  | { ok: false; error: string }

/**
 * Resolve a set of auth-user ids → display names. employees.user_id first
 * (canonical "Last, First M."), profiles fallback (first/last/email). Mirrors
 * the borrowed-guards + records resolvers so names read consistently.
 */
async function resolveUserNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  userIds: string[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  if (userIds.length === 0) return names

  const { data: emps } = await admin
    .from('employees')
    .select('user_id, full_name')
    .in('user_id', userIds)
  for (const e of (emps ?? []) as Array<{ user_id: string | null; full_name: string | null }>) {
    if (e.user_id && e.full_name && !names.has(e.user_id)) names.set(e.user_id, e.full_name)
  }

  const missing = userIds.filter((id) => !names.has(id))
  if (missing.length) {
    const { data: profs } = await admin
      // pii-read: service-role — the only caller passes createAdminClient()
      .from('profiles')
      .select('id, first_name, last_name, email')
      .in('id', missing)
    for (const p of (profs ?? []) as Array<{
      id: string
      first_name: string | null
      last_name: string | null
      email: string | null
    }>) {
      names.set(
        p.id,
        [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.email || '(unnamed)',
      )
    }
  }
  return names
}

export async function getArrivalAoDetails(movementId: string): Promise<ArrivalAoResult> {
  if (!movementId) return { ok: false, error: 'Missing assignment order id.' }

  // View-gate (non-redirecting): the popup is reached from an already-gated page,
  // but the action is independently callable, so verify deployment-view access.
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return { ok: false, error: 'Not authorized to view assignment orders.' }
  }

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row, error } = await (admin as any)
    .from('guard_movement_reports')
    .select(
      'effective_date, expected_return, shift, notes, reviewer_notes, review_status, created_at, submitted_by, reviewed_at, reviewer_id, movement_type',
    )
    .eq('id', movementId)
    .maybeSingle()

  if (error) return { ok: false, error: 'Could not load assignment order details.' }
  if (!row) return { ok: false, error: 'Assignment order not found.' }

  const ids = [row.submitted_by, row.reviewer_id].filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  )
  const names = await resolveUserNames(admin, ids)

  return {
    ok: true,
    data: {
      effective_date: row.effective_date ?? null,
      expected_return: row.expected_return ?? null,
      shift: row.shift ?? null,
      notes: row.notes ?? null,
      reviewer_notes: row.reviewer_notes ?? null,
      review_status: row.review_status,
      created_at: row.created_at,
      supervisor_name: row.submitted_by ? (names.get(row.submitted_by) ?? null) : null,
      reviewed_at: row.reviewed_at ?? null,
      reviewer_name: row.reviewer_id ? (names.get(row.reviewer_id) ?? null) : null,
      systemFiled: isSystemFiledAo(row),
    },
  }
}
