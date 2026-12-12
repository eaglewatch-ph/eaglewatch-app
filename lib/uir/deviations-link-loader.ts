// lib/uir/deviations-link-loader.ts
//
// Server-side half of lib/uir/deviations-link.ts: computes, for the guards a modal lists, what the Deviations page gate
// (canViewDutyPattern) would admit. Batched: ONE scope read plus a chunked row probe over the listed guards, never a round trip per guard.
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { isAdminRole } from '@/lib/roles'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { deviationsLinkAccess, NO_DEVIATIONS_ACCESS, type DeviationsLinkAccess } from '@/lib/uir/deviations-link'

type ListedGuard = { guardId: string; homeDetachmentId: string | null }

// Well under the 100-UUID limit (h12), and small enough that one chunk's windowed rows stay under PostgREST's 1000-row page.
const PROBE_CHUNK = 20

/**
 * `window` bounds the row probe (the modal's own No-UIR window: the listed guards have attendance rows there by construction);
 * a tighter probe than the page's never admits more than the page does. A failed read fails closed (the guard just gets "See UIRs").
 */
export async function loadDeviationsLinkAccess(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  roles: readonly string[],
  guards: readonly ListedGuard[],
  window?: { from: string; to: string },
): Promise<DeviationsLinkAccess> {
  if (isAdminRole(roles)) return deviationsLinkAccess(roles, [])
  if (!roles.includes('sa') && !roles.includes('supervisor')) return NO_DEVIATIONS_ACCESS
  try {
    // Own (alias-aware) + head-client detachments: the same set the page's canViewDutyPattern uses. null = admin (handled above).
    const allowed = (await getSaActionableDetachmentIds(supabase, userId, false)) ?? []
    const inScope = new Set(allowed)
    const undecided = Array.from(new Set(guards.filter((g) => !g.homeDetachmentId || !inScope.has(g.homeDetachmentId)).map((g) => g.guardId)))
    const visible = new Set<string>()
    const bounds = window ? { from: phtDayBoundsUtc(window.from).gteUtc, to: phtDayBoundsUtc(window.to).lteUtc } : null

    // Session client on purpose: only rows the viewer may already read count (the page's probe).
    for (const chunk of chunkIds(undecided, PROBE_CHUNK)) {
      let q = supabase.from('dtr_entries').select('guard_id').in('guard_id', chunk)
      if (window) q = q.gte('work_date', window.from).lte('work_date', window.to)
      const { data, error } = await q.limit(1000)
      if (error) { console.error('[uir-queue] deviations dtr probe failed', { error }); continue }
      for (const r of (data ?? []) as Array<{ guard_id: string }>) visible.add(r.guard_id)
    }
    for (const chunk of chunkIds(undecided.filter((id) => !visible.has(id)), PROBE_CHUNK)) {
      let q = supabase.from('guard_soundoffs').select('guard_id').in('guard_id', chunk).is('deleted_at', null)
      if (bounds) q = q.gte('submitted_at', bounds.from).lte('submitted_at', bounds.to)
      const { data, error } = await q.limit(1000)
      if (error) { console.error('[uir-queue] deviations soundoff probe failed', { error }); continue }
      for (const r of (data ?? []) as Array<{ guard_id: string }>) visible.add(r.guard_id)
    }
    return deviationsLinkAccess(roles, allowed, [...visible])
  } catch (error) {
    // A failing read must never reject the queue page (h19): the modal then just offers "See UIRs".
    console.error('[uir-queue] deviations link access failed', { error })
    return NO_DEVIATIONS_ACCESS
  }
}
