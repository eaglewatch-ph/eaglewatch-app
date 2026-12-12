// lib/showcase/audit-snapshot.ts
import { createClient } from '@/lib/supabase/server'
import type { AuditSnapshot } from '@/lib/showcase/audit-diff'

export const SHOWCASE_AUDIT_KEY = 'showcase.last_public_audit'

export async function getShowcaseAuditSnapshot(): Promise<AuditSnapshot | null> {
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', SHOWCASE_AUDIT_KEY)
    .maybeSingle()
  const raw = data?.value
  if (!raw) return null
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!v || !Array.isArray(v.clientNames) || !Array.isArray(v.cities)) return null
    return { at: String(v.at ?? ''), by: String(v.by ?? ''), clientNames: v.clientNames, cities: v.cities }
  } catch {
    return null
  }
}
