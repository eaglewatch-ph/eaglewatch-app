'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import {
  findSimilarDetachments,
  loadNameCandidates,
  type SimilarDetachment,
} from '@/lib/detachments/similar-names'
import { assertSectionView } from '@/lib/admin-rbac/require'

/**
 * Live near-duplicate lookup for the Add / Edit Detachment form.
 *
 * Read-only and advisory, so it gates on `requireAdmin()` alone — the page it
 * runs from is already behind `requireAdminSection('clients')`, and the result
 * exposes nothing the masterlist doesn't already show. The blocking decision is
 * NOT made here: createDetachment / updateDetachment re-run the same pure
 * matcher server-side, because a client-side check can always be outrun by a
 * fast submit.
 */
export async function findSimilarDetachmentNames(input: {
  name: string
  clientId: string | null
  excludeId?: string | null
}): Promise<SimilarDetachment[]> {
  await requireAdmin()
  await assertSectionView('clients')
  const name = (input.name ?? '').trim()
  if (!name || !input.clientId) return []

  const supabase = await createClient()
  const candidates = await loadNameCandidates(supabase, input.clientId)
  // No coordinates on the input: a site being typed isn't geocoded yet, so
  // distance only enters on the server-side re-check after resolveLocation.
  return findSimilarDetachments(candidates, {
    name,
    clientId: input.clientId,
    excludeId: input.excludeId ?? null,
  }).slice(0, 4)
}
