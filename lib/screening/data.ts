import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { resolveScreeningCriteria } from './resolve'
import type { RawScreeningCriteria, ResolvedScreeningCriteria } from './types'
import { parseScreeningForm, screeningPatchIsEmpty, type ScreeningPatch } from './form'
const COLS = 'id, client_id, detachment_id, min_age, max_age, min_height_cm, min_education, extra'
export async function getClientScreeningCriteria(clientId: string): Promise<RawScreeningCriteria | null> {
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('screening_criteria').select(COLS).eq('client_id', clientId).maybeSingle()
  return (data as RawScreeningCriteria) ?? null
}
export async function getDetachmentScreeningRow(detachmentId: string): Promise<RawScreeningCriteria | null> {
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('screening_criteria').select(COLS).eq('detachment_id', detachmentId).maybeSingle()
  return (data as RawScreeningCriteria) ?? null
}
/** Resolve effective criteria for a detachment (its override + its client default). */
export async function getResolvedScreeningForDetachment(
  detachmentId: string, clientId: string | null,
): Promise<ResolvedScreeningCriteria> {
  const [det, client] = await Promise.all([
    getDetachmentScreeningRow(detachmentId),
    clientId ? getClientScreeningCriteria(clientId) : Promise.resolve(null),
  ])
  return resolveScreeningCriteria(client, det)
}
/**
 * Upsert (or delete-when-empty) the screening_criteria row for one scope,
 * reading the screen_* fields out of an existing form's FormData.
 * Call from updateDetachment / updateClient AFTER the parent row is saved.
 * Auth: relies on the caller's existing gate + RLS (admin-write).
 */
export async function upsertScreeningCriteriaFromForm(
  fd: FormData, scope: { clientId: string } | { detachmentId: string },
): Promise<void> {
  const patch: ScreeningPatch = parseScreeningForm(fd)
  const supabase = await createClient()
  const filterCol = 'clientId' in scope ? 'client_id' : 'detachment_id'
  const filterVal = 'clientId' in scope ? scope.clientId : scope.detachmentId
  if (screeningPatchIsEmpty(patch)) {
    const { error } = await (supabase as any).from('screening_criteria').delete().eq(filterCol, filterVal)
    if (error) throw new Error(error.message)
    return
  }
  const { data: existing } = await (supabase as any)
    .from('screening_criteria').select('id').eq(filterCol, filterVal).maybeSingle()
  const row = { ...patch, [filterCol]: filterVal, updated_at: new Date().toISOString() }
  if (existing?.id) {
    const { error } = await (supabase as any).from('screening_criteria').update(row).eq('id', existing.id)
    if (error) throw new Error(error.message)
  } else {
    const { error } = await (supabase as any).from('screening_criteria').insert(row)
    if (error) throw new Error(error.message)
  }
}
