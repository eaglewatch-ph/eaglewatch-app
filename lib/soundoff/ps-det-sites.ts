// lib/soundoff/ps-det-sites.ts
//
// The operational Planet Sports detachments — the ONLY sites the new-inspection
// form's picker can offer. The PS detachment list (to decide whether "+ New
// Inspection" is usable) and the new-inspection page (to decide between the form
// and an empty state) both read it here, so the two can never disagree.
//
// "Paused" means the read SUCCEEDED and returned zero sites. A failed read also
// yields an empty list, but that is not the same fact — on error callers keep
// today's behaviour (link and form stay available). That includes a failed (or
// empty) lookup of the Planet Sports client row: without its id the detachments
// read would be unscoped, offering other clients' sites or reporting a false
// "paused", so it is reported as an error and the detachments query never runs.

import { DEFAULT_TTL_MS } from '@/lib/forms/draft-storage'

export type PsDetOption = { id: string; name: string }
export type OperationalPsDetachments = { options: PsDetOption[]; error: boolean }

export const PS_DET_PAUSED_MESSAGE =
  'No operational Planet Sports detachments — new inspections are paused.'

export const PS_DET_PAUSED_HINT =
  'A new inspection needs an operational Planet Sports detachment to be filed against.'

const DRAFT_KEPT_DAYS = Math.round(DEFAULT_TTL_MS / (24 * 60 * 60 * 1000))

/** What happens to a draft saved on the new-inspection form while it is paused:
 *  drafts expire (`readDraft` deletes one past the storage TTL), so promise the
 *  real lifetime, not that it will come back. */
export const PS_DET_DRAFT_NOTE = `A draft you saved is kept for ${DRAFT_KEPT_DAYS} days.`

/** Operational detachments of the Planet Sports client, ordered by name.
 *  supabase-js returns `{ error }` rather than throwing, so the failure is
 *  reported in the result, never caught. */
export async function loadOperationalPsDetachments(
  // The `detachments` columns used here are not all in the generated types.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
): Promise<OperationalPsDetachments> {
  const { data: psClient, error: clientError } = await supabase
    .from('clients').select('id').eq('name', 'Planet Sports').single()
  const psId = (psClient as { id?: string } | null)?.id
  // No client id → the detachments read could not be scoped. Never run it.
  if (clientError || !psId) return { options: [], error: true }

  const { data, error } = await supabase
    .from('detachments')
    .select('id, name')
    .eq('status', 'operational')
    .eq('client_id', psId)
    .order('name')
  return { options: error ? [] : ((data ?? []) as PsDetOption[]), error: !!error }
}

/** True only for a genuine "zero operational sites" — never for a failed read. */
export function isNewInspectionPaused(r: OperationalPsDetachments): boolean {
  return !r.error && r.options.length === 0
}
