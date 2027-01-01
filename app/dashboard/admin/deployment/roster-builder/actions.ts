'use server'

import { unstable_rethrow } from 'next/navigation'
import { requireAdmin, requireUser } from '@/lib/auth'
import { requireAdminSection, requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { loadRosterTarget, loadCandidatePool, listRosterDrafts, getRosterDraft } from '@/lib/roster/data'
import { loadFailedText } from '@/lib/ui/failure-text'
import type { RosterPlan, TransferMode } from '@/lib/roster/types'

// ---------------------------------------------------------------------------
// buildRoster — compute-heavy pool scan
// ---------------------------------------------------------------------------

export async function buildRoster(
  detachmentId: string,
  transferMode: 'surplus' | 'any',
): Promise<{ ok: true; data: RosterPlan } | { error: string }> {
  try {
    await requireAdminSection('deployment')
    // requireAdminSection admits a profile with admin_classifications but no admin role; loadCandidatePool reads with the service role, so require the admin tier too (throws Forbidden, returned as { error } below).
    await requireAdmin()
    const user = await requireUser()
    const limit = await gate('roster_build', `user:${user.id}`, {
      userId: user.id,
      resourceType: 'roster_build',
    })
    if (!limit.allowed) return { error: rateLimitError(limit, 'roster_build').message }

    // A lost read in either load answers a fixed sentence, never its own text.
    try {
      const target = await loadRosterTarget(detachmentId)
      if (!target) return { error: 'Detachment not found.' }

      const plan = await loadCandidatePool(target, { transferMode })
      return { ok: true as const, data: plan }
    } catch (e: unknown) {
      unstable_rethrow(e)
      console.error('[roster-builder] could not build the roster', { error: e })
      return { error: loadFailedText('the roster') }
    }
  } catch (err: unknown) {
    if (err instanceof Error && (err as any).digest?.startsWith('NEXT_REDIRECT')) throw err
    return { error: err instanceof Error ? err.message : 'Failed to build roster.' }
  }
}

// ---------------------------------------------------------------------------
// saveRosterDraft — upsert a saved shortlist
// ---------------------------------------------------------------------------

export async function saveRosterDraft(input: {
  id?: string
  detachmentId: string
  name: string
  transferMode: 'surplus' | 'any'
  targetSnapshot: unknown
  candidates: unknown
}): Promise<{ ok: true } | { error: string }> {
  try {
    const g = await requireAdminSectionEdit('deployment', 'edit roster drafts')
    if (!g.ok) return { error: g.error }

    const user = await requireUser()

    const { createClient } = await import('@/lib/supabase/server')
    const supabase = await createClient()

    if (input.id) {
      // Update existing draft
      const { error } = await (supabase as any)
        .from('roster_drafts')
        .update({
          name: input.name,
          transfer_mode: input.transferMode,
          target_snapshot: input.targetSnapshot,
          candidates: input.candidates,
          updated_at: new Date().toISOString(),
        })
        .eq('id', input.id)
      if (error) return { error: error.message }
    } else {
      // Insert new draft
      const { error } = await (supabase as any)
        .from('roster_drafts')
        .insert({
          detachment_id: input.detachmentId,
          name: input.name,
          transfer_mode: input.transferMode,
          target_snapshot: input.targetSnapshot,
          candidates: input.candidates,
          created_by: user.id,
        })
      if (error) return { error: error.message }
    }

    return { ok: true }
  } catch (err: unknown) {
    if (err instanceof Error && (err as any).digest?.startsWith('NEXT_REDIRECT')) throw err
    return { error: err instanceof Error ? err.message : 'Failed to save draft.' }
  }
}

// ---------------------------------------------------------------------------
// deleteRosterDraft — remove a saved draft
// ---------------------------------------------------------------------------

export async function deleteRosterDraft(id: string): Promise<{ ok: true } | { error: string }> {
  try {
    const g = await requireAdminSectionEdit('deployment', 'edit roster drafts')
    if (!g.ok) return { error: g.error }

    const { createClient } = await import('@/lib/supabase/server')
    const supabase = await createClient()

    const { error } = await (supabase as any).from('roster_drafts').delete().eq('id', id)
    if (error) return { error: error.message }

    return { ok: true }
  } catch (err: unknown) {
    if (err instanceof Error && (err as any).digest?.startsWith('NEXT_REDIRECT')) throw err
    return { error: err instanceof Error ? err.message : 'Failed to delete draft.' }
  }
}

// ---------------------------------------------------------------------------
// listDrafts — fetch saved drafts for a detachment
// ---------------------------------------------------------------------------

// authz-ok: requireAdminSection('deployment') gates it, and its only data path, listRosterDrafts (lib/roster/data.ts), reads through the session client
// (RLS applies); the module's service-role read is loadCandidatePool (lib/roster/data.ts), which buildRoster reaches behind requireAdmin().
export async function listDrafts(
  detachmentId: string,
): Promise<
  { id: string; name: string; transfer_mode: string; created_at: string; updated_at: string }[]
> {
  await requireAdminSection('deployment')
  return listRosterDrafts(detachmentId)
}

// ---------------------------------------------------------------------------
// getDraft — fetch a single draft (including saved candidates JSONB)
// ---------------------------------------------------------------------------

// authz-ok: requireAdminSection('deployment') gates it, and its only data path, getRosterDraft (lib/roster/data.ts), reads through the session client
// (RLS applies); the module's service-role read is loadCandidatePool (lib/roster/data.ts), which buildRoster reaches behind requireAdmin().
export async function getDraft(id: string): Promise<{
  ok: true
  data: {
    id: string
    detachment_id: string
    name: string
    transfer_mode: string
    target_snapshot: unknown
    candidates: unknown
    created_by: string | null
    created_at: string
    updated_at: string
  }
} | { error: string }> {
  try {
    await requireAdminSection('deployment')
    const draft = await getRosterDraft(id)
    if (!draft) return { error: 'Draft not found.' }
    return { ok: true, data: draft }
  } catch (err: unknown) {
    if (err instanceof Error && (err as any).digest?.startsWith('NEXT_REDIRECT')) throw err
    return { error: err instanceof Error ? err.message : 'Failed to load draft.' }
  }
}
