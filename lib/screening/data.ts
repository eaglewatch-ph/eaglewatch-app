import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { resolveScreeningCriteria } from './resolve'
import type { RawScreeningCriteria, ResolvedScreeningCriteria } from './types'
import { changedScreeningColumns, parseScreeningForm, screeningPatchIsEmpty, type ScreeningPatch } from './form'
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
 * `opened` (an edit form's values as it opened): only the columns that differ from it are written over the stored row,
 * and none differing writes nothing.
 */
export async function upsertScreeningCriteriaFromForm(
  fd: FormData, scope: { clientId: string } | { detachmentId: string }, opened?: ScreeningPatch,
): Promise<void> {
  const patch: ScreeningPatch = parseScreeningForm(fd)
  const changed = opened ? changedScreeningColumns(opened, patch) : null
  if (changed && changed.length === 0) return
  const supabase = await createClient()
  const filterCol = 'clientId' in scope ? 'client_id' : 'detachment_id'
  const filterVal = 'clientId' in scope ? scope.clientId : scope.detachmentId
  const write: Partial<ScreeningPatch> = changed ? Object.fromEntries(changed.map((c) => [c, patch[c]])) : patch
  let next = patch
  if (changed) {
    const { data: stored, error } = await (supabase as any)
      .from('screening_criteria').select('min_age, max_age, min_height_cm, min_education').eq(filterCol, filterVal).maybeSingle()
    if (error) throw new Error(error.message)
    next = {
      min_age: stored?.min_age ?? null, max_age: stored?.max_age ?? null,
      min_height_cm: stored?.min_height_cm ?? null, min_education: stored?.min_education ?? null,
      ...write,
    }
  }
  if (screeningPatchIsEmpty(next)) {
    const { error } = await (supabase as any).from('screening_criteria').delete().eq(filterCol, filterVal)
    if (error) throw new Error(error.message)
    return
  }
  const { data: existing } = await (supabase as any)
    .from('screening_criteria').select('id').eq(filterCol, filterVal).maybeSingle()
  const key = { [filterCol]: filterVal, updated_at: new Date().toISOString() }
  if (existing?.id) {
    const { error } = await (supabase as any).from('screening_criteria').update({ ...write, ...key }).eq('id', existing.id)
    if (error) throw new Error(error.message)
  } else {
    const { error } = await (supabase as any).from('screening_criteria').insert({ ...next, ...key })
    if (error) throw new Error(error.message)
  }
}
