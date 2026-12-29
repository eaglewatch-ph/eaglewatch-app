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
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { gateFor, inScope, isRealDate } from '@/lib/dmc/cell-scope'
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

// authz-ok: delegates to gateFor in lib/dmc/cell-scope.ts, which calls requireSectionView('reports-sa') / requireSupervisorOrAdmin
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

export type DtrCellDarPostResult = { ok: true; data: { post: string | null; filed: boolean } } | { error: string }

// The post(s) the guard was entered on in the filed DAR that day (drafts are not filed), asked for only when a DAR-owned cell's card opens.
// The name is the one snapshotted at submit, as the DAR prints read it. `filed` false = no line was readable: the gate admits
// viewers whose row security hides the site's DAR (zero rows, no error), so that is not "no post entered".
// authz-ok: same gateFor + inScope as loadDtrCellSoundoffs
export async function loadDtrCellDarPost(input: {
  surface: DtrCellSoundoffsInput['surface']
  detachmentId: string
  workDate: string
  guardId: string
}): Promise<DtrCellDarPostResult> {
  const { surface, detachmentId, workDate, guardId } = input
  if ((surface !== 'reports-sa' && surface !== 'supervisor-dmc') || !UUID_RE.test(detachmentId) || !UUID_RE.test(guardId) || !isRealDate(workDate)) {
    return { error: ERR_INVALID }
  }
  try {
    const gate = await gateFor(surface)
    if (!gate.ok) return { error: ERR_DENIED }
    const supabase = await createClient()
    const det = detachmentId.toLowerCase()
    if (!(await inScope(supabase, gate, [det], workDate))?.has(det)) return { error: ERR_DENIED }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('dar_entries')
      .select('post_name_at_submit, detachment_posts!post_id(post_name)')
      .eq('detachment_id', det)
      .eq('guard_id', guardId)
      .eq('work_date', workDate)
      .in('draft_or_submitted', ['submitted', 'amended'])
    if (error) throw error
    const rows = (data ?? []) as { post_name_at_submit: string | null; detachment_posts: { post_name: string | null } | null }[]
    const names = [...new Set(rows.map((r) => r.post_name_at_submit ?? r.detachment_posts?.post_name).filter(Boolean))]
    return { ok: true, data: { post: names.join(', ') || null, filed: rows.length > 0 } }
  } catch (e) {
    if (isNextRedirect(e)) throw e
    console.error('[dtr-cell-dar-post] load failed', { surface, detachmentId, error: e })
    return { error: ERR_FAILED }
  }
}
