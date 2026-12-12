// What date the LIVE store list is "as of": the newest committed import (the date of the file it came from,
// else when it was committed) and the newest manual store edit. Read-only; callers MUST be admin-gated
// (mcdo_store_imports is admin-only and not in the generated types). Only JSON paths of parsed_payload are
// selected, never the whole payload.
import type { FileDateBasis } from './file-date'

type AdminClient = ReturnType<typeof import('@/lib/supabase/admin').createAdminClient>

export type LiveAsOf = {
  imported: { at: string; dayOnly: boolean } | null
  manualEdit: { at: string } | null
}

/** null = a read failed (the caller decides: the preview warns nothing, the commit refuses). */
export async function loadLiveAsOf(admin: AdminClient): Promise<LiveAsOf | null> {
  let imp: { data: unknown; error: unknown }
  let edit: { data: unknown; error: unknown }
  try {
    ;[imp, edit] = await Promise.all([
      (admin as any).from('mcdo_store_imports')
        .select('committed_at, file_saved_at:parsed_payload->>fileSavedAt, file_date_basis:parsed_payload->>fileDateBasis')
        .eq('status', 'committed').not('committed_at', 'is', null)
        .order('committed_at', { ascending: false }).limit(1).maybeSingle(),
      // edited_at is written only by the hand-edit action (stores/actions.ts), never by an import, a closure or a
      // Reconcile link, so the newest value among manually edited stores IS the newest hand edit: one row in SQL.
      (admin as any).from('mcdo_stores')
        .select('edited_at').eq('manually_edited', true).not('edited_at', 'is', null)
        .order('edited_at', { ascending: false, nullsFirst: false }).limit(1).maybeSingle(),
    ])
  } catch (e) {
    console.error('[mcdo-import] reading the live data date failed', e)
    return null
  }
  if (imp.error) {
    console.error('[mcdo-import] reading the live data date failed', { error: imp.error })
    return null
  }
  if (edit.error) {
    console.error('[mcdo-import] reading the newest manual edit failed', { error: edit.error })
    return null
  }
  return liveAsOfFrom(
    imp.data as { committed_at: string | null; file_saved_at: string | null; file_date_basis: FileDateBasis | null } | null,
    (edit.data as { edited_at: string | null } | null)?.edited_at ?? null,
  )
}

/** The live date from rows that are already read: the newest committed import (its file date, else its commit time) and the newest hand edit. */
export function liveAsOfFrom(
  i: { committed_at: string | null; file_saved_at: string | null; file_date_basis: FileDateBasis | null } | null,
  editAt: string | null,
): LiveAsOf {
  const importedAt = i?.file_saved_at ?? i?.committed_at ?? null
  return {
    imported: importedAt ? { at: importedAt, dayOnly: !!i?.file_saved_at && i.file_date_basis === 'file-name' } : null,
    manualEdit: editAt ? { at: editAt } : null,
  }
}

/** The newest hand edit among the stores one read returned: edited_at is written only by the hand-edit action, so the newest value among manually edited stores IS it. */
export function newestManualEdit(stores: { manually_edited: boolean; edited_at?: string | null }[]): string | null {
  let best: string | null = null
  for (const s of stores) {
    if (!s.manually_edited || !s.edited_at) continue
    if (!best || Date.parse(s.edited_at) > Date.parse(best)) best = s.edited_at
  }
  return best
}
