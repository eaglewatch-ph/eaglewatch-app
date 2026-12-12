// A CLOSED McDo store may still be linked to a post when every approved, unsent UIR of that post happened on or before the store's
// closure day: lib/mcdo-form/payload.ts only holds a report as `store_closed` when the store closed BEFORE the incident day, so such
// reports send normally once the link exists. One rule for the reconcile page (what the manual picker offers) and for the link
// action (what the server accepts, never trusting the client). Days are PHT calendar days, "YYYY-MM-DD".
import { phtDateOf } from '@/lib/datetime/pht'
import { incidentPht } from '@/lib/mcdo-form/incident-time'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

type Admin = { from: (t: string) => any }

/**
 * uir_mcdo_sends states that still wait to be sent: every state the post-link invalidation (invalidateMcdoSendsForDetachments) resets,
 * i.e. all but the locked sent / skipped_duplicate / uncertain and not_eligible. A failed, skipped_repeat, skipped_franchise or claimed
 * (sending) row is reset to received by the link, so it counts like a held one.
 */
export const UNSENT_STATES = ['received', 'held', 'skipped_repeat', 'skipped_franchise', 'awaiting_ai', 'queued', 'sending', 'failed'] as const

/**
 * @param closedAtIso the store's `closed_at`.
 * @param incidentDays PHT incident day of each held / approved-unsent UIR of the post ('' = unreadable).
 * @param opts.allowNoIncidents the picker needs at least one held incident to offer a closed store (false); the server only refuses
 *   a store that would hold a report as `store_closed`, so a post with nothing waiting may still take a closed store the
 *   suggestions already show (true).
 */
export function closedStoreLinkable(
  closedAtIso: string,
  incidentDays: readonly string[],
  opts: { allowNoIncidents: boolean },
): boolean {
  let closedDay = ''
  try { closedDay = phtDateOf(closedAtIso) } catch { return false }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(closedDay)) return false
  if (incidentDays.length === 0) return opts.allowNoIncidents
  return incidentDays.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= closedDay)
}

type UirRow = { id: string; detachment_id: string | null; store_id: string | null; incident_date: string; when_text: string | null; filed_at: string | null; created_at: string }
const UIR_COLUMNS = 'id, detachment_id, store_id, incident_date, when_text, filed_at, created_at'

/**
 * PHT incident days of every held / approved-unsent McDo UIR, grouped by detachment (a UIR's detachment is its own, else its store's, as
 * the sender resolves it). A constant number of set-based reads for ALL the given detachments, never one round of reads per detachment:
 * (1) the UIRs with their own detachment, (2) the stores of those detachments, (3) the UIRs without a detachment filed at those stores.
 * Every `.in` list is chunked and every read paged to completion (selectAllInChunks, unique id ordering). A UIR seen twice counts once.
 * Each given id has an entry, keyed lower-case (empty = nothing waiting). THROWS on a failed read: callers treat that as "not allowed", never as "no incidents".
 */
export async function loadUnsentIncidentDaysByDetachment(admin: Admin, detachmentIds: readonly string[]): Promise<Map<string, string[]>> {
  // Keys are lower-case, as the database answers uuids: an upper-case id from a caller must still find its rows (a miss would read as "nothing waiting").
  const ids = [...new Set(detachmentIds.map((d) => d.toLowerCase()))]
  const out = new Map<string, string[]>(ids.map((id) => [id, []]))
  if (ids.length === 0) return out
  const unsent = (q: any) => q.in('uir_mcdo_sends.state', [...UNSENT_STATES])
  const select = `${UIR_COLUMNS}, uir_mcdo_sends!inner(state)`
  const [own, stores] = await Promise.all([
    selectAllInChunks<UirRow>(ids, (chunk) => unsent(admin.from('guard_uirs').select(select).in('detachment_id', chunk))),
    selectAllInChunks<{ id: string; detachment_id: string }>(ids, (chunk) => admin.from('stores').select('id, detachment_id').in('detachment_id', chunk)),
  ])
  const detOfStore = new Map(stores.map((s) => [s.id, s.detachment_id]))
  const viaStore = detOfStore.size === 0
    ? []
    : await selectAllInChunks<UirRow>([...detOfStore.keys()], (chunk) => unsent(admin.from('guard_uirs').select(select).is('detachment_id', null).in('store_id', chunk)))
  const seen = new Set<string>()
  for (const u of [...own, ...viaStore]) {
    if (seen.has(u.id)) continue
    seen.add(u.id)
    const det = u.detachment_id ?? (u.store_id ? detOfStore.get(u.store_id) : undefined)
    const days = det ? out.get(det) : undefined
    if (days) days.push(incidentPht(u.incident_date, u.when_text, u.filed_at ?? u.created_at).day)
  }
  return out
}

/** One detachment's incident days: the grouped read for a single id, so the link action and the page share one code path. THROWS like it. */
export async function loadUnsentIncidentDays(admin: Admin, detachmentId: string): Promise<string[]> {
  return (await loadUnsentIncidentDaysByDetachment(admin, [detachmentId])).get(detachmentId.toLowerCase()) ?? []
}
