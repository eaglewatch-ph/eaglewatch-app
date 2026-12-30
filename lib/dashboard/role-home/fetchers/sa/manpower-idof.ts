import { getSitesBoard } from '@/lib/dashboard/role-home/fetchers/sites-board'

/**
 * Thin wrapper over getSitesBoard (which wraps getCoverageForDetachments) —
 * the same function the supervisor's My Sites card uses. Returns { understaffed, total }
 * matching the supervisor card's semantics exactly.
 *
 * Invariant #3: headcount = IDOF (never ds_count/ns_count). The underlying
 * getCoverageForDetachments already handles chunking (50-id batches) and IDOF
 * math, so we don't reinvent it here.
 *
 * NOTE: dets here should carry a name so getSitesBoard can build SiteHealth
 * rows. The SA home passes detachmentId+name from ctx.sa.stores or
 * ctx.detachmentIds. If only ids are available (no name), the row still
 * computes correctly (name is display-only).
 */
export async function getSaManpowerVsIdof(
  supabase: unknown,
  dets: { id: string; name: string }[],
): Promise<{ understaffed: number; total: number }> {
  if (dets.length === 0) return { understaffed: 0, total: 0 }
  const board = await getSitesBoard(supabase, dets)
  return { understaffed: board.understaffedCount, total: board.total }
}
