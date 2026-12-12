'use server'
// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/template-snapshot-action.ts
//
// MVP "snapshot today's roster as default template" action. Admin-only.
// Captures whatever's currently in dar_entries for (detachment, work_date)
// into dar_templates.defaults_json keyed by post_id. Last-write-wins across
// DS/NS for the same post (templates are per-post, not per-shift) — chosen
// deliberately to keep the template shape simple; a finer-grained editor is
// a Q2 follow-up.

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'

type Result = { ok: true } | { error: string }

export async function snapshotRosterAsTemplate(
  detachmentId: string,
  workDate: string,
  templateName: string = 'Default',
): Promise<Result> {
  try {
    // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
    // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
    // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
    // classification is read-only here. Key is 'manhour' — the only caller sits
    // under /dashboard/admin/manhour/dar/[detachment_id]/[date].
    await requireAdmin()
    const gate = await requireSectionEdit('manhour')
    if (!gate.ok) return { error: gate.error }
    const supabase = await createClient()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: entries, error: fetchErr } = await (supabase as any)
      .from('dar_entries')
      .select('post_id, shift, guard_id, status_code, time_in, time_out')
      .eq('detachment_id', detachmentId)
      .eq('work_date', workDate)
    if (fetchErr) return { error: fetchErr.message }

    const defaults: Record<string, {
      default_guard_id: string | null
      default_status_code: string
      default_time_in: string | null
      default_time_out: string | null
    }> = {}
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const e of (entries ?? []) as any[]) {
      defaults[e.post_id] = {
        default_guard_id: e.guard_id,
        default_status_code: e.status_code,
        default_time_in: e.time_in,
        default_time_out: e.time_out,
      }
    }

    if (Object.keys(defaults).length === 0) {
      return { error: 'No rows to snapshot for this date.' }
    }

    // Upsert so re-snapshotting overwrites the prior default.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: upsertErr } = await (supabase as any).from('dar_templates').upsert({
      detachment_id: detachmentId,
      name: templateName,
      defaults_json: defaults,
      is_default: true,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'detachment_id,name' })
    if (upsertErr) return { error: upsertErr.message }

    revalidatePath(`/dashboard/admin/manhour/dar/${detachmentId}/${workDate}`)
    return { ok: true }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Failed to snapshot roster as template' }
  }
}
