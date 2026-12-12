import type { SupabaseClient } from '@supabase/supabase-js'

/** Pure: collapse open ddo_regen_requests rows to the set of detachment ids that
 *  carry at least one open request (drives the command-center "regen requested"
 *  badge). */
export function openRegenDetSet(rows: { detachment_id: string }[]): Set<string> {
  return new Set(rows.map((r) => r.detachment_id))
}

/** Resolve every open regeneration request for a detachment. Called after a fresh
 *  DDO is generated (the new document satisfies the request) and by the admin
 *  "Dismiss" action. Awaited but errors are silently suppressed at the call site —
 *  never blocks DDO generation. */
export async function resolveOpenRegenRequests(
  supabase: SupabaseClient,
  detachmentId: string,
  resolvedBy: string | null,
): Promise<void> {
  await (supabase as any)
    .from('ddo_regen_requests')
    .update({ status: 'resolved', resolved_by: resolvedBy, resolved_at: new Date().toISOString() })
    .eq('detachment_id', detachmentId)
    .eq('status', 'open')
}
