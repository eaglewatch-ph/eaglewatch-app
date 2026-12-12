'use server'

/* eslint-disable @typescript-eslint/no-explicit-any */
// promotion_order_signatories — admin CRUD via a single saveAll() action
// that delete-then-inserts the current submission. Simple and predictable
// (avoids per-row diffing + soft-delete state).

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSettingsEdit } from '@/lib/admin-rbac/require'

type Result = { ok?: true; error?: string }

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
  const { data: { user } } = await supabase.auth.getUser()

  const labels = formData.getAll('role_label').map(String)
  const names  = formData.getAll('name').map(String)
  const titles = formData.getAll('title').map(String)

  const rows = labels.map((role_label, i) => ({
    role_label: role_label.trim(),
    name: (names[i] ?? '').trim(),
    title: (titles[i] ?? '').trim(),
    sort_order: (i + 1) * 10,
    active: true,
    updated_at: new Date().toISOString(),
    updated_by: user?.id ?? null,
  })).filter((r) => r.role_label.length > 0 && r.name.length > 0)

  // Replace the entire list per submit. Cheaper than diffing and matches
  // the editor UX (you see + save the full list every time).
  const { error: delErr } = await (supabase as any)
    .from('promotion_order_signatories')
    .delete()
    .gte('sort_order', 0)
  if (delErr) return { error: `Could not clear list: ${delErr.message}` }

  if (rows.length > 0) {
    const { error: insErr } = await (supabase as any)
      .from('promotion_order_signatories')
      .insert(rows)
    if (insErr) return { error: insErr.message }
  }

  for (const p of PREVIEW_PATHS) revalidatePath(p)
  return { ok: true }
}
