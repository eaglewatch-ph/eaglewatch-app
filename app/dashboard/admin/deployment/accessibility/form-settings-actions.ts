'use server'

// Saves the guard accessibility form settings (the Form tab). Every authorization decision is made twice: here (the admin tier AND the
// Deployment edit right, requireAdminSectionEdit) and inside save_accessibility_form_settings() (the same pair in SQL), which is the
// only write path to the table. The RPC also writes the history and the audit row in its own transaction, so there is no
// logAuditEvent call here. Errors are fixed texts: nothing from the database or the input is echoed.

import { revalidatePath } from 'next/cache'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { parseFormSettingsForSave } from '@/lib/accessibility/form-settings'
import { MISSING_FUNCTION_CODES, MISSING_TABLE_CODES, hasCode } from '@/lib/deployment-stats/schema-errors'

export type SaveFormSettingsResult =
  | { ok: true; revision: number; updatedAt: string }
  | { error: string; conflict?: true }

const DENIED = "You don't have permission to change the form."
const NOT_SET_UP = 'The form settings are not set up yet.'
const CONFLICT = 'Someone else saved the form; reload to see their changes (your edits are kept here).'
const FAILED = "Couldn't save the form. Please try again."

type RpcClient = {
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{
    data: { revision?: unknown; updatedAt?: unknown } | null
    error: { code?: string; message?: string } | null
  }>
}

export async function saveAccessibilityFormSettings(raw: unknown, expectedRevision: number): Promise<SaveFormSettingsResult> {
  const gate = await requireAdminSectionEdit('deployment', 'change the form')
  if (!gate.ok) return { error: gate.retryAfter ? FAILED : DENIED }

  const parsed = parseFormSettingsForSave(raw)
  if (!parsed.ok) return { error: parsed.error }
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) return { error: FAILED }

  const supabase = await createClient()
  const { data, error } = await (supabase as unknown as RpcClient).rpc('save_accessibility_form_settings', {
    p_settings: parsed.settings,
    p_expected_revision: expectedRevision,
  })
  if (error) {
    if (hasCode(error, MISSING_FUNCTION_CODES) || hasCode(error, MISSING_TABLE_CODES)) return { error: NOT_SET_UP }
    if (error.code === '42501') return { error: DENIED }
    if (error.message?.includes('accessibility_form_conflict')) return { error: CONFLICT, conflict: true }
    console.error('[accessibility-form] save failed')
    return { error: FAILED }
  }
  const revision = typeof data?.revision === 'number' ? data.revision : null
  const updatedAt = typeof data?.updatedAt === 'string' ? data.updatedAt : null
  if (revision === null || updatedAt === null) {
    console.error('[accessibility-form] save returned no revision')
    return { error: FAILED }
  }

  // No client refresh follows (the editor repaints from this result), so these two revalidates are the only re-render.
  revalidatePath('/accessibility/new')
  revalidatePath('/dashboard/admin/deployment/accessibility')
  return { ok: true, revision, updatedAt }
}
