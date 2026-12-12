import 'server-only'

// lib/offline/picker-seed-scope.ts
// The ONE server round-trip the offline picker cache needs (spec §7.1): the
// list of detachment ids the user can supervise, used to scope the cached
// employee slice. Accessible-detachment scoping is server-only
// (getAccessibleDetachmentIds imports next/headers), so it can't run in the
// client seeder — hence this tiny server read, served by GET
// /api/offline/picker-seed-scope (a route handler, not a Server Action: see
// app/api/training/enrollment-sync/route.ts). Called only when ONLINE, so the
// NetworkOnly SW (never-stale invariant) is irrelevant.
//
// Admins get canSeedEmployees:false on purpose — an admin's "accessible" set is
// "everyone" (~11k rows), which we deliberately do NOT cache. Admin offline
// picker value is low (desk work); the field-staff (SA/supervisor) scoped slice
// is the target. Detachments are cached for everyone separately (no scope).

import { requireSAScope, getAccessibleDetachmentIds } from '@/lib/dtr-scope'

export async function getPickerSeedScope(): Promise<{
  accessibleDetachmentIds: string[]
  canSeedEmployees: boolean
}> {
  const scope = await requireSAScope()
  if (scope.error || !scope.user) return { accessibleDetachmentIds: [], canSeedEmployees: false }
  if (scope.isAdmin) return { accessibleDetachmentIds: [], canSeedEmployees: false }
  const ids = await getAccessibleDetachmentIds(scope.supabase, scope.user.id, false)
  const list = ids ?? []
  return { accessibleDetachmentIds: list, canSeedEmployees: list.length > 0 }
}
