// lib/guard-requests/decision-support.ts
//
// Surface for the "Detachment Details" + "Guard Details" sections on every
// request form (and on the admin detail view).
//
// DB-touching helpers — wrap supabase queries for the panels.
// Pure projection math + return-shape types live in decision-support-pure.ts
// (re-exported below so existing importers — including the unit tests — keep
// working). The split exists so 'use client' panels can import the pure
// helpers without dragging `next/headers` into the client bundle.

import { createClient } from '@/lib/supabase/server'
import { addMonthsPHT, todayPHT } from '@/lib/datetime/pht'
import type { RequestType } from './types'
import { snapshotFromAtom, type DetachmentSnapshot, type GuardDetails } from './decision-support-pure'
import { readSnapshotAtom, SNAPSHOT_POOL_SELECT } from '@/lib/demand/snapshot-read'
import { isLiveDetachment } from '@/lib/detachments/pools'

// Re-export pure helpers and types so existing import paths keep working.
export {
  projectMddbdo,
  projectedLackingRegulars,
  projectedLackingRelievers,
  snapshotFromAtom,
} from './decision-support-pure'
export type { DetachmentSnapshot, GuardDetails } from './decision-support-pure'

// ── DB-touching helpers (server-only) ─────────────────────────

// Pooled decision support (sub-detachments spec §4 / §5.1 / §8). A main and its live
// subs are ONE pool, so a request about a sub reads the MAIN's snapshot row.
//
// Order matters (Review Focus 3):
//   1. RESOLVE the main from the snapshot's STAMPED membership (a request can be about a past date,
//      and a sub may have been unlinked since) — with a minimal select, no figures.
//   2. VISIBILITY (§8): a viewer whose accessible set lacks the resolved main gets `pooled` and no
//      figure query is ever issued.
//   3. FIGURES from the main's row, through readSnapshotAtom (stamped pool row or legacy row).
// Missing evidence is `unavailable`, never zero figures.
//
// Snapshots are sparse (a background process refreshes them on page load + cron, not every calendar
// day), and start_date may be in the future for VL requests — so we pick the most recent snapshot
// <= date as a best-effort proxy for "current capacity". reliever_ratio lives on detachments, not the
// snapshot, so the figures query embeds it (the legacy atom needs it). The embed is the QUALIFIED
// `detachments!detachment_id` — detachments gained a self-FK, so a bare `detachments(...)` is ambiguous.
//
// `viewerAccessibleIds`: null = admin (sees everything); otherwise the viewer's WHOLE accessible set.
const FIGURES_SELECT =
  // The DB column is still named `gd_weekly_reduction` (see migration
  // 20260505180200_demand_chart_revision_rpc_rewrite.sql); the PostgREST alias renames it to
  // `gd_dow_reductions` in the response so app code can use the clearer name.
  'detachment_id, snapshot_date, on_duty_count, regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count, gd_dow_reductions:gd_weekly_reduction, ' +
  SNAPSHOT_POOL_SELECT +
  ', detachments!detachment_id!inner(name, reliever_ratio)'

type FiguresRow = Parameters<typeof readSnapshotAtom>[0] & {
  detachments: { name: string | null; reliever_ratio: string | null } | { name: string | null; reliever_ratio: string | null }[] | null
}

function first<T>(x: T | T[] | null | undefined): T | null {
  return Array.isArray(x) ? (x[0] ?? null) : (x ?? null)
}

export async function getDetachmentSnapshot(
  detachmentId: string,
  date: string,                                          // YYYY-MM-DD
  viewerAccessibleIds: ReadonlySet<string> | null,
): Promise<DetachmentSnapshot> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  // (1) Resolve the main — no figures read yet.
  const { data: own, error: ownErr } = await sb
    .from('demand_snapshots')
    .select('detachment_id, snapshot_date, pool_detachment_id')
    .eq('detachment_id', detachmentId)
    .lte('snapshot_date', date)
    .order('snapshot_date', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (ownErr) throw new Error(`Failed to load detachment snapshot: ${ownErr.message}`)

  let mainId = detachmentId
  let mainName: string | null = null          // known without a figure query only when main !== detachmentId
  let exactDate: string | null = null         // read the main's row on THIS snapshot_date (historical membership)
  let viaCurrentLink = false

  if (own) {
    exactDate = own.snapshot_date as string
    // `!= null`: a row without the pool column is legacy, never stamped
    if (own.pool_detachment_id != null && own.pool_detachment_id !== detachmentId) mainId = own.pool_detachment_id as string
  } else {
    // No row <= date (an empty sub never gets one): only today's link is known.
    const { data: me, error: meErr } = await sb
      .from('detachments').select('id, parent_detachment_id').eq('id', detachmentId).maybeSingle()
    if (meErr) throw new Error(`Failed to load detachment: ${meErr.message}`)
    const parentId = (me?.parent_detachment_id ?? null) as string | null
    if (!parentId) return { kind: 'unavailable' }
    const { data: parent, error: parentErr } = await sb
      .from('detachments').select('id, name, status, end_date').eq('id', parentId).maybeSingle()
    if (parentErr) throw new Error(`Failed to load main detachment: ${parentErr.message}`)
    if (!parent || !isLiveDetachment(parent, todayPHT())) return { kind: 'unavailable' }
    mainId = parent.id as string
    mainName = (parent.name as string | null) ?? null
    viaCurrentLink = true
  }

  // (2) Visibility (§8) on the resolved main, before any figure is read.
  if (mainId !== detachmentId && viewerAccessibleIds !== null && !viewerAccessibleIds.has(mainId)) {
    if (mainName === null) {
      const { data: m, error: mErr } = await sb.from('detachments').select('id, name').eq('id', mainId).maybeSingle()
      if (mErr) throw new Error(`Failed to load main detachment: ${mErr.message}`)
      mainName = (m?.name as string | null) ?? null
    }
    return { kind: 'pooled', mainName: mainName ?? 'its main detachment' }
  }

  // (3) Figures from the main's row: the same snapshot_date when membership came from a stamp or the
  // requested detachment's own row; the latest row <= date when it came from today's link.
  let q = sb.from('demand_snapshots').select(FIGURES_SELECT).eq('detachment_id', mainId)
  q = exactDate !== null ? q.eq('snapshot_date', exactDate) : q.lte('snapshot_date', date)
  const { data, error } = await q.order('snapshot_date', { ascending: false }).limit(1).maybeSingle()
  if (error) throw new Error(`Failed to load detachment snapshot: ${error.message}`)
  if (!data) return { kind: 'unavailable' }

  // (4) Atom → figures. A stamped main gives the pool atom; a legacy row gives the legacy atom.
  const row = data as FiguresRow
  const emb = first(row.detachments)
  const read = readSnapshotAtom(row, emb?.reliever_ratio ?? null)
  if (read.kind === 'pooled') return { kind: 'unavailable' }   // a main's row stamped to another main: inconsistent evidence
  let poolLabel: string | null = null
  const members = row.pool_member_count ?? 0
  if (members > 1) {
    const subs = members - 1
    poolLabel = `Pooled: ${emb?.name ?? 'main'} + ${subs} sub${subs === 1 ? '' : 's'}${viaCurrentLink ? ' (current link)' : ''}`
  }
  return snapshotFromAtom(read.atom, poolLabel)
}

export async function getGuardDetails(
  guardId: string,
  requestType: RequestType
): Promise<GuardDetails> {
  const supabase = await createClient()
  const today = new Date() // tenure math below (an instant, not a date)
  // 3/6/12 months before the PHT day (the old `new Date()` copy was the UTC
  // day — yesterday before 08:00 PHT).
  const phtToday = todayPHT()
  const cutoffs = [3, 6, 12].map((m) => addMonthsPHT(phtToday, -m))

  // All 4 reads in parallel (project memory: Always optimize loading times)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const [empRes, c3Res, c6Res, c12Res] = await Promise.all([
    sb.from('employees').select('full_name,guard_code,start_date').eq('id', guardId).single(),
    sb.from('guard_requests').select('id', { count: 'exact', head: true })
      .eq('subject_guard_id', guardId).eq('request_type', requestType).gte('filed_at', cutoffs[0]),
    sb.from('guard_requests').select('id', { count: 'exact', head: true })
      .eq('subject_guard_id', guardId).eq('request_type', requestType).gte('filed_at', cutoffs[1]),
    sb.from('guard_requests').select('id', { count: 'exact', head: true })
      .eq('subject_guard_id', guardId).eq('request_type', requestType).gte('filed_at', cutoffs[2]),
  ])
  const emp = empRes.data
  const c3 = c3Res.count ?? 0
  const c6 = c6Res.count ?? 0
  const c12 = c12Res.count ?? 0

  const tenureMonths = emp?.start_date
    ? Math.floor((today.getTime() - new Date(emp.start_date).getTime()) / (1000 * 60 * 60 * 24 * 30))
    : 0

  return {
    fullName: emp?.full_name ?? '—',
    guardCode: emp?.guard_code ?? '—',
    hireDate: emp?.start_date ?? null,
    tenureMonths,
    pastCounts: { last3mo: c3, last6mo: c6, last12mo: c12 },
  }
}

// Coinciding requests: other guards with pending/approved requests overlapping the date(s)
export async function getCoincidingRequests(
  detachmentId: string,
  startDate: string,
  endDate: string,
  excludeGuardId: string,
) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_requests')
    .select('id,request_type,status,start_date,end_date,subject_guard_id,employees!subject_guard_id(full_name)')
    .eq('detachment_id', detachmentId)
    .in('status', ['pending', 'approved'])
    .neq('subject_guard_id', excludeGuardId)
    .lte('start_date', endDate)
    .or(`end_date.is.null,end_date.gte.${startDate}`)
    .order('start_date')
  return data ?? []
}
