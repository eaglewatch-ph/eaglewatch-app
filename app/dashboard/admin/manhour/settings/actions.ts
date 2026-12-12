'use server'
// Dedicated server action for Manhour settings.
// Owns ONLY the crosscheck_supervisor_response_sla_hours key.
// This intentional split prevents the general saveSettings action (which
// iterates all KNOWN_KEYS) from blanking the SLA when submitted, and
// prevents the SLA input from being inadvertently blanked by the general
// settings form.

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'

export async function saveManhourSettings(
  _prev: { success?: boolean; error?: string },
  formData: FormData
): Promise<{ success?: boolean; error?: string }> {
  // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
  // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
  // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
  // classification is read-only here. Key is 'manhour' — the only caller sits
  // under /dashboard/admin/manhour/settings.
  await requireAdmin()
  const gate = await requireSectionEdit('manhour')
  if (!gate.ok) return { error: gate.error }

  const raw = Number(formData.get('crosscheck_supervisor_response_sla_hours'))
  if (!Number.isFinite(raw) || raw < 1 || raw > 720) {
    return { error: 'SLA must be between 1 and 720 hours.' }
  }
  const hours = Math.round(raw)

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('app_settings')
    .upsert(
      {
        key: 'crosscheck_supervisor_response_sla_hours',
        value: String(hours),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    )

  if (error) return { error: error.message }
  revalidatePath('/dashboard/admin/manhour/settings')
  return { success: true }
}
