'use server'

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { loadPublicShowcaseData } from '@/lib/showcase/public-feed'
import { SHOWCASE_AUDIT_KEY } from '@/lib/showcase/audit-snapshot'

export async function markShowcaseAudited(): Promise<{ ok: true } | { error: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  const now = new Date().toISOString()
  const payload = await loadPublicShowcaseData()
  const snapshot = {
    at: now,
    by: gate.access.userId,
    clientNames: payload.consentedClients.map((c) => c.name).sort(),
    cities: payload.cities.map((c) => c.city).filter(Boolean).sort(),
  }

  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('app_settings')
    .upsert(
      { key: SHOWCASE_AUDIT_KEY, value: JSON.stringify(snapshot), updated_at: now },
      { onConflict: 'key' },
    )
  if (error) {
    console.error('[showcase] markShowcaseAudited upsert failed', error)
    return { error: 'Failed to save audit snapshot' }
  }
  return { ok: true }
}
