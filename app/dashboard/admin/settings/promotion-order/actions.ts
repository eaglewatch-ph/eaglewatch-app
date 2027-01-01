'use server'

/* eslint-disable @typescript-eslint/no-explicit-any */
// promotion_order_signatories is saved whole, by save_promotion_signatories: one transaction, refused when the list changed
// since the editor was opened.

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSettingsEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { SUPERVISOR_RETRY_TEXT, supervisorResultText } from '@/lib/employees/supervisor-results'

type SignatoryValues = { role_label: string; name: string; title: string }
/** `saved` = the list as now stored: what the next save must find. */
type Result = { ok?: true; error?: string; saved?: SignatoryValues[] }

const PREVIEW_PATHS = [
  '/dashboard/admin/settings/promotion-order',
]

export async function saveSignatories(
  _prev: Result,
  formData: FormData,
): Promise<Result> {
  await requireAdmin()
  await requireSettingsEdit()
  const supabase = await createClient()

  const labels = formData.getAll('role_label').map(String)
  const names  = formData.getAll('name').map(String)
  const titles = formData.getAll('title').map(String)
  const rows = labels.map((role_label, i) => ({
    role_label: role_label.trim(),
    name: (names[i] ?? '').trim(),
    title: (titles[i] ?? '').trim(),
  }))

  let expected: unknown = null
  try { expected = JSON.parse(String(formData.get('expected'))) } catch { /* refused below */ }
  if (!Array.isArray(expected)) return { error: SUPERVISOR_RETRY_TEXT }

  const { data, error } = await (supabase as any).rpc('save_promotion_signatories', { p_rows: rows, p_expected: expected })
  if (error) {
    console.error('[promotion-order] could not save the signatories', { error })
    return { error: SUPERVISOR_RETRY_TEXT }
  }
  const refused = supervisorResultText('save_promotion_signatories', data?.result)
  if (refused) return { error: refused }

  await logAuditEvent({ action: AUDIT_ACTIONS.settings.updated, resourceType: 'promotion_order_signatories', metadata: { count: rows.length } })
  for (const p of PREVIEW_PATHS) revalidatePath(p)
  return { ok: true, saved: rows }
}
