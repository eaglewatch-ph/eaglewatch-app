'use server'

import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getSaUirQueueCount } from './uir-queue'
import { getSaSoundoffTodayCount } from './soundoff-count'

/** Total actionable UIRs (pending + for_revision) for the SA's scope. null on error. */
// authz-ok: role-checked — uses the invoker client; guard_uirs RLS ("read scoped",
// supabase/migrations/034_guard_uirs_extend.sql) independently restricts sa-role rows to the
// caller's own sa_store_assignments, so caller-supplied store ids outside real scope return 0.
export async function pollSaUirCount(scope: {
  storeIds: string[]
  detachmentIds: string[]
}): Promise<number | null> {
  try {
    const supabase = await createClient()
    // Local JWT verification: these fire on a client polling interval, so a
    // per-poll /auth/v1/user round-trip multiplied across tabs is exactly the
    // load pattern that melted during the Aug 5 auth degradation.
    const user = await getAuthUser()
    if (!user) return null
    const { pending, forRevision } = await getSaUirQueueCount(supabase, scope)
    return pending + forRevision
  } catch {
    return null
  }
}

/** Count of guard sound-offs filed today across the SA's detachments. null on error. */
// authz-ok: role-checked — uses the invoker client; guard_soundoffs RLS ("read own or higher",
// 003_reports_attendance.sql) already grants any sa/supervisor/admin org-wide read, so the
// caller-supplied ids grant nothing beyond what the role already has.
export async function pollSaSoundoffCount(scope: {
  detachmentIds: string[]
}): Promise<number | null> {
  try {
    const supabase = await createClient()
    // Local JWT verification: these fire on a client polling interval, so a
    // per-poll /auth/v1/user round-trip multiplied across tabs is exactly the
    // load pattern that melted during the Aug 5 auth degradation.
    const user = await getAuthUser()
    if (!user) return null
    return await getSaSoundoffTodayCount(supabase, scope.detachmentIds)
  } catch {
    return null
  }
}
