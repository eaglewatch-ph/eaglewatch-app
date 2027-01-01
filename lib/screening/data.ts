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
  const key = { [filterCol]: filterVal, updated_at: new Date().toISOString() }
  if (changed) {
    // Another editor may be saving this scope: nothing is decided on an earlier read.
    const write: Partial<ScreeningPatch> = Object.fromEntries(changed.map((c) => [c, patch[c]]))
    const update = () => (supabase as any).from('screening_criteria')
      .update({ ...write, ...key }).eq(filterCol, filterVal).select('min_age, max_age, min_height_cm, min_education')
    let { data: rows, error } = await update()
    if (!error && !rows?.length) {
      if (Object.values(write).every((v) => v == null)) return
      error = (await (supabase as any).from('screening_criteria').insert({ ...write, ...key })).error
      // Another editor created the row in between.
      if (error?.code === '23505') {
        ({ data: rows, error } = await update())
        // That row is gone again: nothing was stored.
        if (!error && !rows?.length) throw new Error('someone else changed them at the same time. Please save again.')
      }
    }
    if (error) throw new Error(error.message)
    if (rows?.[0] && screeningPatchIsEmpty(rows[0])) {
      // Only while it is still empty at the moment of the delete.
      const { error: deleteError } = await (supabase as any).from('screening_criteria').delete().eq(filterCol, filterVal)
        .is('min_age', null).is('max_age', null).is('min_height_cm', null).is('min_education', null)
      if (deleteError) throw new Error(deleteError.message)
    }
    return
  }
  if (screeningPatchIsEmpty(patch)) {
    const { error } = await (supabase as any).from('screening_criteria').delete().eq(filterCol, filterVal)
    if (error) throw new Error(error.message)
    return
  }
  const { data: existing } = await (supabase as any)
    .from('screening_criteria').select('id').eq(filterCol, filterVal).maybeSingle()
  if (existing?.id) {
    const { error } = await (supabase as any).from('screening_criteria').update({ ...patch, ...key }).eq('id', existing.id)
    if (error) throw new Error(error.message)
  } else {
    const { error } = await (supabase as any).from('screening_criteria').insert({ ...patch, ...key })
    if (error) throw new Error(error.message)
  }
}
