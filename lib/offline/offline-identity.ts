import 'server-only'

// lib/offline/offline-identity.ts
// One round-trip that resolves the logged-in user's offline identity. Served by
// GET /api/offline/identity, which refreshPickerCache fetches (online only) — a
// route handler, not a Server Action, for the reason in
// app/api/training/enrollment-sync/route.ts (a mount-time action makes React
// client-render every not-yet-revealed streamed boundary). Returns null when
// unauthenticated so the seeder simply skips. No throw — best-effort like the rest of the seed path.
import { createClient } from '@/lib/supabase/server'
import { toCachedIdentity, type CachedIdentity } from './identity'
import { findEmployeeIdForUserRead, getAuthUser } from '@/lib/auth'
import { hasRole, isAdminRole, activeRolesOf } from '@/lib/roles'
import type { UserRole } from '@/types/auth'
import { employeeForUser } from '@/lib/employees/employee-for-user'
import { getGuardWhereToReport } from '@/lib/dashboard/role-home/fetchers/guard/where-to-report'
import { getGuardDutyStreak } from '@/lib/dashboard/role-home/fetchers/guard/streak'
import { getSaScopeForEmployee, clientBucket } from '@/lib/dashboard/role-home/fetchers/sa/scope'
import { getPrescribedHoursMatrix } from '@/lib/soundoff/prescribed-matrix-cache'
import { todayPHT } from '@/lib/datetime/pht'
import { SOUNDOFF_EMPLOYEE_TYPES } from '@/lib/soundoff/employee-types'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'

export async function getOfflineIdentity(): Promise<CachedIdentity | null> {
  const supabase = await createClient()
  // Local JWT verification — read-only cache seeding that fires on mount for
  // every session; no reason to block it on the auth server.
  const user = await getAuthUser()
  if (!user) return null

  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .maybeSingle<{ roles: string[]; status: string }>()
  // A failed read is not "no roles": the roles decide the whole identity, so seed nothing (null keeps the prior cache) (#2196).
  if (profileErr) return null

  // Accept guard, sa or supervisor (all three file guard sound-offs); 'guard' < 'sa' < 'supervisor' so ASC order picks the guard row first.
  // Matched by user_id OR linked_user_ids: a second login of the same guard/SA gets the same offline identity
  // (otherwise it seeds no employee, no SA store scope and no where-to-report).
  // employeeForUser: the primary user_id row wins (type order breaks a tie), a lone alias row is used, an
  // ambiguous alias seeds no employee.
  const { row: emp, error: empErr } = await employeeForUser<{
    id: string; employee_type: string; detachment_id: string | null; shift: string | null
    guard_code: string | null; full_name: string | null; detachments: { name: string | null } | null
  }>(supabase, user.id, 'identity', {
    types: SOUNDOFF_EMPLOYEE_TYPES, order: { column: 'employee_type', ascending: true },
  })
  if (empErr) console.error('[offline-identity] employee lookup failed; seeding without an employee', empErr)

  // Every active store's baseline, per shift — not just the guard's home store.
  // The offline form picks from this map exactly as the online one picks from
  // the server-rendered props, so an offline guard covering elsewhere is
  // measured against the store they are actually at (defect D3).
  let prescribedHours: CachedIdentity['prescribedHours'] = null
  {
    // Per-date server cache — the matrix is identical for every active user,
    // so seeding N sessions costs one RPC per TTL window, not N.
    const rows = await getPrescribedHoursMatrix(supabase, todayPHT())
    if (rows.length) {
      prescribedHours = {}
      for (const r of rows) {
        const cur = prescribedHours[r.detachment_id] ?? { prescribed_ds: null, prescribed_ns: null }
        if (r.shift === 'DS') cur.prescribed_ds = Number(r.hours)
        else if (r.shift === 'NS') cur.prescribed_ns = Number(r.hours)
        prescribedHours[r.detachment_id] = cur
      }
    }
  }

  // Guard offline resilience (Phase 5): cache where-to-report + streak so the
  // /offline fallback can show logistics without a network round-trip. Reads are
  // best-effort — failures MUST NOT break identity seeding.
  let whereToReport: CachedIdentity['whereToReport'] = null
  let dutyStreak: number | null = null
  if (emp?.employee_type === 'guard' && emp?.id) {
    const [w, s] = await Promise.all([
      getGuardWhereToReport(supabase, emp.id).catch(() => null),
      getGuardDutyStreak(emp.id).catch(() => null),
    ])
    if (w) {
      whereToReport = {
        address: w.address,
        mapHref: w.mapHref,
        supervisorName: w.supervisorName,
        supervisorPhone: w.supervisorPhone,
        detachmentPhone: w.detachmentPhone,
      }
    }
    dutyStreak = s ?? null
  }

  // SA offline resilience (Phase 6): cache assigned store scope so the
  // /offline fallback can show the SA's stores without a network round-trip.
  // Best-effort — failures MUST NOT break identity seeding.
  let saScope: CachedIdentity['saScope'] = null
  if (emp?.employee_type === 'sa' && emp?.id) {
    const scope = await getSaScopeForEmployee(supabase, emp.id).catch(() => null)
    if (scope) {
      saScope = {
        clients: scope.clients,
        stores: scope.stores.map((s) => ({
          id: s.id,
          name: s.name,
          client: clientBucket(s.clientName),
        })),
      }
    }
  }

  const roles = activeRolesOf(profile)

  // Supervisor cold-open entry (PR3): cache the supervisor's assigned
  // detachments (id + name) so the offline hub can offer exactly the set the
  // server membership gate (requireSupervisorOrAdmin) will accept. Admins get
  // null on purpose — their gate is "all detachments" (~600), which the hub
  // resolves from the full cached `detachments` store instead of baking here.
  // A failed read is not "supervises nothing": caching [] would hide every detachment from the offline hub. So a non-admin supervisor whose
  // scope read failed keeps null = "scope unknown" while the confirmed roles still come back; the seeder (seedIdentityCache) then keeps
  // a same-role cache and never a stale admin one (#2196).
  let assignedDetachments: { id: string; name: string }[] | null = null
  if (roles.includes('supervisor') && !isAdminRole(roles)) {
    const link = await findEmployeeIdForUserRead(supabase, user.id)
    const empId = link.employeeId
    if (link.readFailed) {
      // scope unknown: stays null
    } else if (empId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: rows, error: rowsErr } = await (supabase as any)
        .from('detachment_supervisors')
        .select('detachment_id, detachments!inner(id, name)')
        .eq('employee_id', empId)
      if (!rowsErr) {
        const seen = new Set<string>()
        const list: { id: string; name: string }[] = []
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const r of (rows ?? []) as any[]) {
          const d = r.detachments
          if (!d || seen.has(d.id)) continue
          seen.add(d.id)
          list.push({ id: d.id, name: d.name })
        }
        list.sort((a, b) => a.name.localeCompare(b.name))
        assignedDetachments = list
      }
    } else {
      assignedDetachments = []
    }
  }

  // Confirm Arrival entry: the sidebar shows it (lib/nav/admin-nav.ts Guard group, requiresArrival;
  // lib/nav/visibility.ts isGroupVisible + isLinkVisible) when the global switch is on and the viewer is a
  // guard or in the admin tier. The per-detachment flag is not part of the entry rule (it gates a submit).
  const arrivalAvailable =
    isArrivalSoundoffGloballyEnabled() && (isAdminRole(roles) || hasRole(roles as UserRole[], 'guard'))

  return toCachedIdentity({
    userId: user.id,
    roles,
    employee: emp
      ? {
          id: emp.id,
          employee_type: emp.employee_type ?? null,
          detachment_id: emp.detachment_id ?? null,
          shift: emp.shift ?? null,
          guard_code: emp.guard_code ?? null,
          full_name: emp.full_name ?? null,
          detachment_name: emp.detachments?.name ?? null,
        }
      : null,
    prescribedHours, // per-(detachment, shift) IDOF baselines; null when unavailable
    assignedDetachments,
    whereToReport, // Phase 5: guard offline resilience
    dutyStreak, // Phase 5: guard offline resilience
    saScope, // Phase 6: SA offline resilience
    arrivalAvailable,
  })
}
