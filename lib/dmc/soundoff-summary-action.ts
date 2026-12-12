'use server'

// lib/dmc/soundoff-summary-action.ts
//
// Loads the full sound-off details (SoundoffSummary) for ONE clicked DTR/DMC cell. The pages no
// longer ship every cell's details in the RSC payload (they were ~70% of it); the grid only knows a
// cell HAS a sound-off, and SoundoffCellCard asks for the rest on click.
//
// Authorization mirrors, per surface, what the page that renders the grid enforces today (hard rule
// h13: a server action is its own endpoint, the page gate does not cover it):
//   'reports-sa'      McDonald's + Planet Sports DTR pages: requireSectionViewPage('reports-sa') +
//                     loadDmcScope (lib/dtr/dmc-scope.ts). Here: the section VIEW gate, a role gate
//                     (admin tier / SA / supervisor), then the detachment must be one the page would
//                     draw: McDonald's or Planet Sports, served on the cell's date (active, or closed with the date on or before its last day and outside any closed period), and — for a scoped SA — one of their
//                     own or their head client's (getSaActionableDetachmentIds; the same set the page
//                     passes the card as saDetachmentIds). Admin tier sees every store; a supervisor
//                     with no SA role is limited to their own stores like a scoped SA (row-scoped
//                     RLS; canBrowseAllStores is admin tier / head SA only).
//   'supervisor-dmc'  supervisors-portal/dmc/page.tsx: requireSupervisorOrAdmin, and the detachment
//                     must be in access.detachmentIds (exactly the page's `detId` check).
// `detachmentId` is the CELL's detachment: it supplies the duty end times (minutesPastEnd), as the old
// per-block toSummary did, and must pass the surface check. The grids slot sound-offs into a cell by
// guard + date only, so a cell can carry a sound-off of the guard's OTHER visible store: each requested
// sound-off is loaded first (live rows only) and EVERY distinct detachment among them must pass the same
// surface check. A missing id or any out-of-scope detachment returns an error and no data.
// Reads use the caller's own cookie client (RLS), never the admin client.
import { createClient } from '@/lib/supabase/server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import { isCoveredOn } from '@/lib/coverage-windows-core'
import { isServedInPeriod, loadClosedPeriods } from '@/lib/detachments/served-on'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { loadSoundoffSummaries, type SoundoffSummary } from '@/lib/dmc/soundoff-summary'
import { UUID_RE } from '@/lib/uuid'

export type DtrCellSoundoffsInput = {
  surface: 'reports-sa' | 'supervisor-dmc'
  detachmentId: string
  /** The grid date (YYYY-MM-DD) the cell is on; anchors an NS end that crosses midnight. */
  workDate: string
  /** 1-3 sound-off ids of the clicked cell (start / end / day off). */
  soundoffIds: string[]
}

export type DtrCellSoundoffsResult =
  | { ok: true; data: { summaries: Record<string, SoundoffSummary> } }
  | { error: string }

const ERR_DENIED = "You don't have access to these sound-offs. Sign in again or ask an admin for access."
const ERR_INVALID = 'That request was not valid. Reload the page and try again.'
const ERR_NOT_FOUND = 'Those sound-offs were not found. Reload the page and try again.'
const ERR_FAILED = "Couldn't load the sound-off details. Try again."

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/
/** The only clients whose DTR pages use the 'reports-sa' grid. */
const REPORTS_SA_CLIENTS = new Set(['McDonalds', 'Planet Sports'])

function isRealDate(s: string): boolean {
  if (!YMD_RE.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

type Parsed = { surface: DtrCellSoundoffsInput['surface']; detachmentId: string; workDate: string; soundoffIds: string[] }

function parseInput(input: unknown): Parsed | null {
  if (typeof input !== 'object' || input === null) return null
  const i = input as Record<string, unknown>
  if (i.surface !== 'reports-sa' && i.surface !== 'supervisor-dmc') return null
  if (typeof i.detachmentId !== 'string' || !UUID_RE.test(i.detachmentId)) return null
  if (typeof i.workDate !== 'string' || !isRealDate(i.workDate)) return null
  if (!Array.isArray(i.soundoffIds) || i.soundoffIds.length < 1 || i.soundoffIds.length > 3) return null
  if (!i.soundoffIds.every((x): x is string => typeof x === 'string' && UUID_RE.test(x))) return null
  return {
    surface: i.surface,
    detachmentId: i.detachmentId.toLowerCase(),
    workDate: i.workDate,
    soundoffIds: [...new Set((i.soundoffIds as string[]).map((x) => x.toLowerCase()))],
  }
}

type Gate = { ok: true; allowsDetachments: (supabase: Awaited<ReturnType<typeof createClient>>, detachmentIds: string[], workDate: string) => Promise<boolean>; requireClient: boolean } | { ok: false }

/** The role/section gate for a surface, plus how to decide whether a given detachment is in the caller's scope. */
async function gateFor(surface: Parsed['surface']): Promise<Gate> {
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

type DetachmentRow = {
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
async function inScope(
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

export async function loadDtrCellSoundoffs(input: DtrCellSoundoffsInput): Promise<DtrCellSoundoffsResult> {
  const parsed = parseInput(input)
  if (!parsed) return { error: ERR_INVALID }
  const { surface, detachmentId, workDate, soundoffIds } = parsed

  try {
    const gate = await gateFor(surface)
    if (!gate.ok) return { error: ERR_DENIED }

    const supabase = await createClient()
    // The cell's own detachment first: it must pass, and it supplies the duty end times.
    const cellScope = await inScope(supabase, gate, [detachmentId], workDate)
    const cellDet = cellScope?.get(detachmentId)
    if (!cellDet) return { error: ERR_DENIED }

    const loaded = await loadSoundoffSummaries(supabase, {
      soundoffIds,
      workDate,
      detachment: { duty_ds_end: cellDet.duty_ds_end ?? null, duty_ns_end: cellDet.duty_ns_end ?? null },
      // Per sound-off: every distinct detachment among the rows (the cell's was just proven).
      authorize: async (ids) => {
        const others = ids.filter((id) => id !== detachmentId)
        return others.length === 0 || (await inScope(supabase, gate, others, workDate)) !== null
      },
    })
    if (!loaded.ok) return { error: loaded.reason === 'denied' ? ERR_DENIED : ERR_NOT_FOUND }
    return { ok: true, data: { summaries: Object.fromEntries(loaded.summaries) } }
  } catch (e) {
    if (isNextRedirect(e)) throw e
    console.error('[dtr-cell-soundoffs] load failed', { surface, detachmentId, error: e })
    return { error: ERR_FAILED }
  }
}
