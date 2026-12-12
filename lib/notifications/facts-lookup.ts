// lib/notifications/facts-lookup.ts
import { createAdminClient } from '@/lib/supabase/admin'

/** Best-effort employee full name by id (service-role; returns undefined on any failure). */
export async function lookupEmployeeName(employeeId: string | null | undefined): Promise<string | undefined> {
  if (!employeeId) return undefined
  try {
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (admin as any)
      .from('employees').select('full_name').eq('id', employeeId).maybeSingle()
    return data?.full_name ?? undefined
  } catch (e) {
    console.error('[facts-lookup] employee name failed', e)
    return undefined
  }
}

/** Best-effort detachment name by id (service-role; returns undefined on any failure). */
export async function lookupDetachmentName(detachmentId: string | null | undefined): Promise<string | undefined> {
  if (!detachmentId) return undefined
  try {
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (admin as any)
      .from('detachments').select('name').eq('id', detachmentId).maybeSingle()
    return data?.name ?? undefined
  } catch (e) {
    console.error('[facts-lookup] detachment name failed', e)
    return undefined
  }
}
