// lib/dmc/cell-scope.ts
//
// The per-surface gate + detachment-scope check behind the DTR cell actions (loadDtrCellSoundoffs, loadDtrCellCompliance).
// NOT a 'use server' file: the actions import it, it is never an endpoint of its own (hard rule h13: every action calls gateFor
// itself). The authorization rules are described in the header of lib/dmc/soundoff-summary-action.ts.
import { createClient } from '@/lib/supabase/server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import { isCoveredOn } from '@/lib/coverage-windows-core'
import { isServedInPeriod, loadClosedPeriods } from '@/lib/detachments/served-on'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

export type DtrCellSurface = 'reports-sa' | 'supervisor-dmc'

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/
/** The only clients whose DTR pages use the 'reports-sa' grid. */
const REPORTS_SA_CLIENTS = new Set(['McDonalds', 'Planet Sports'])

export function isRealDate(s: string): boolean {
  if (!YMD_RE.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

export type Gate = { ok: true; allowsDetachments: (supabase: Awaited<ReturnType<typeof createClient>>, detachmentIds: string[], workDate: string) => Promise<boolean>; requireClient: boolean } | { ok: false }

/** The role/section gate for a surface, plus how to decide whether a given detachment is in the caller's scope. */
export async function gateFor(surface: DtrCellSurface): Promise<Gate> {
  if (surface === 'reports-sa') {
    const gate = await requireSectionView('reports-sa')
    if (!gate.ok) return { ok: false }
    const { access } = gate
    // Same people the DTR pages and their raw export serve (lib/dtr/raw-export-handler.ts, requireSAScope).
    if (!(access.isAdmin || access.roles.includes('sa') || access.roles.includes('supervisor'))) return { ok: false }
    return {
      ok: true,
      requireClient: true,
      allowsDetachments: async (supabase, detachmentIds, workDate) => {
        if (access.isAdmin) return true
        // A scoped SA / head SA / pure supervisor: the stores the page gives them (own ∪ head client).
        // RLS row-scopes sound-offs per site, so a supervisor no longer browses the whole client
        // (canBrowseAllStores is admin tier / head SA only).
        const allowed = await getSaActionableDetachmentIds(supabase, access.userId, false)
        if (allowed === null) return true
        const outside = detachmentIds.filter((id) => !allowed.includes(id))
        if (outside.length === 0) return true
        // READ-ONLY coverage (#2102): a store the viewer covers on the cell's date may be READ (the grid shows it; RLS keeps the covered
        // dates). The own / head set above stays the write gate. A failed coverage read is just "not covered".
        const cov = await loadViewerCoverageWindows(supabase, access.userId, { from: workDate, to: workDate })
        return cov.ok && outside.every((id) => isCoveredOn(cov.windows, id, workDate))
      },
    }
  }
  // 'supervisor-dmc'. requireSupervisorOrAdmin redirects a signed-out caller (rethrown by the caller)
  // and throws for any other role.
  let access: Awaited<ReturnType<typeof requireSupervisorOrAdmin>>
  try {
    access = await requireSupervisorOrAdmin()
  } catch (e) {
    if (isNextRedirect(e)) throw e
    return { ok: false }
  }
  return {
    ok: true,
    requireClient: false,
    allowsDetachments: async (_supabase, detachmentIds, _workDate) => detachmentIds.every((id) => access.detachmentIds.includes(id)),
  }
}

export type DetachmentRow = {
  id: string; status: string; end_date: string | null; duty_ds_end: string | null; duty_ns_end: string | null
  clients: { name: string | null } | null
}

/**
 * The surface's scope check for a set of detachments: every one must be in the caller's scope, readable
 * (absent / hidden by RLS is a denial, never an empty success) and — on 'reports-sa' — a McDonald's or
 * Planet Sports store served on `workDate` (an auto-closed store still shows its history up to its last day), as the grid draws
 * it. Returns the rows when all pass, else null.
 * Throws on a failed read.
 */
export async function inScope(
  supabase: Awaited<ReturnType<typeof createClient>>,
  gate: Extract<Gate, { ok: true }>,
  detachmentIds: string[],
  workDate: string,
): Promise<Map<string, DetachmentRow> | null> {
  if (!(await gate.allowsDetachments(supabase, detachmentIds, workDate))) return null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachments')
    .select('id, status, end_date, duty_ds_end, duty_ns_end, clients(name)')
    .in('id', detachmentIds)
  if (error) throw error
  const byId = new Map(((data ?? []) as DetachmentRow[]).map((d) => [d.id, d]))
  // Only terminated stores consult their closed periods (active stores are served on every date).
  const closures = gate.requireClient
    ? await loadClosedPeriods(supabase, [...byId.values()].filter((d) => d.status === 'terminated').map((d) => d.id))
    : []
  for (const id of detachmentIds) {
    const d = byId.get(id)
    if (!d) return null
    if (gate.requireClient) {
      // The cell is one day, so the period is [workDate, workDate].
      if (!REPORTS_SA_CLIENTS.has(d.clients?.name ?? '') || !isServedInPeriod(d, closures, workDate, workDate)) return null
    }
  }
  return byId
}
