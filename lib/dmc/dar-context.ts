// lib/dmc/dar-context.ts — server-only. Everything the DMC needs to show DAR
// sources, conflicts, suggestions and the "no DAR entry" warning. Runs AFTER the
// page's own scope check, with the service role (same stance as the sound-off
// reads for SoundoffCellCard). Every read is paged; a failed page returns an
// error and empty maps — a partial picture would hide conflicts silently.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { ResolutionLite, SoundoffSession } from '@/lib/dmc/dar-source'

export type DarContext = {
  ownedByDet: Map<string, Set<string>>
  ownsFromByDet: Map<string, string | null>
  sessionsByDet: Map<string, SoundoffSession[]>
  /** Keyed `${detachmentId}|${guardId}|${workDate}` (resolve_dtr_conflict is site-scoped), newest resolution first. */
  resolutionsByKey: Map<string, ResolutionLite[]>
  error: string | null
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))

export function mapSession(r: Record<string, unknown>): SoundoffSession {
  return {
    guardId: String(r.guard_id),
    guardName: str(r.guard_name),
    workDate: String(r.work_date),
    detachmentId: String(r.detachment_id),
    startAt: str(r.start_at),
    endAt: str(r.end_at),
    hours: num(r.hours_rendered),
    isDayOff: !!r.is_day_off,
    darClaims: Number(r.dar_claims ?? 0),
    darEntryId: str(r.dar_entry_id),
    darDetachmentId: str(r.dar_detachment_id),
    darDrafts: Number(r.dar_drafts ?? 0),
  }
}

function mapResolution(r: Record<string, unknown>, names: Map<string, string>): ResolutionLite {
  const dar = (r.dar_snapshot ?? {}) as Record<string, unknown>
  const so = (r.soundoff_snapshot ?? {}) as Record<string, unknown>
  return {
    choice: r.choice === 'use_soundoff' ? 'use_soundoff' : 'keep_dar',
    resolvedAt: String(r.resolved_at),
    resolvedByName: r.resolved_by ? names.get(String(r.resolved_by)) ?? null : null,
    note: str(r.note),
    dar: { status: String(dar.status ?? ''), timeIn: str(dar.time_in), timeOut: str(dar.time_out), hours: num(dar.hours) },
    soundoff: { startAt: str(so.start_at), endAt: str(so.end_at), isDayOff: so.kind === 'day_off', hours: num(so.hours) },
  }
}

export async function loadDarContext(input: {
  detachmentIds: string[]; periodStart: string; periodEnd: string
}): Promise<DarContext> {
  const empty = () => ({
    ownedByDet: new Map<string, Set<string>>(),
    ownsFromByDet: new Map<string, string | null>(),
    sessionsByDet: new Map<string, SoundoffSession[]>(),
    resolutionsByKey: new Map<string, ResolutionLite[]>(),
  })
  const out = empty()
  if (input.detachmentIds.length === 0) return { ...out, error: null }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const owned = await fetchAllRows<{ detachment_id: string; work_date: string }>(
      () => admin.rpc('dar_owned_dates', { p_detachment_ids: input.detachmentIds, p_from: input.periodStart, p_to: input.periodEnd })
        .order('detachment_id').order('work_date'),
      1000, { tiebreak: null }) // (detachment_id, work_date) is unique
    for (const r of owned) {
      const set = out.ownedByDet.get(r.detachment_id) ?? new Set<string>()
      set.add(r.work_date)
      out.ownedByDet.set(r.detachment_id, set)
    }
    const ids = [...out.ownedByDet.keys()]
    if (ids.length === 0) return { ...out, error: null }

    const [dets, sessions, resolutions] = await Promise.all([
      selectAllInChunks<{ id: string; dar_owns_hours_from: string | null }>(ids, (chunk) =>
        admin.from('detachments').select('id, dar_owns_hours_from').in('id', chunk)),
      fetchAllRows<Record<string, unknown>>(
        () => admin.rpc('soundoff_sessions_for', { p_detachment_ids: ids, p_from: input.periodStart, p_to: input.periodEnd })
          .order('detachment_id').order('work_date').order('guard_id'),
        1000, { tiebreak: null }), // one row per (detachment_id, work_date, guard_id)
      // Chunked ids, each chunk paged newest-first with the default `id` tiebreak; chunks are
      // merged and re-sorted below because per-chunk order is not a global order.
      selectAllInChunks<Record<string, unknown>>(ids, (chunk) =>
        admin.from('dtr_conflict_resolutions')
          .select('id, detachment_id, guard_id, work_date, choice, note, dar_snapshot, soundoff_snapshot, resolved_by, resolved_at')
          .in('detachment_id', chunk)
          .gte('work_date', input.periodStart).lte('work_date', input.periodEnd)
          .order('resolved_at', { ascending: false })),
    ])
    for (const d of dets) out.ownsFromByDet.set(d.id, d.dar_owns_hours_from ?? null)

    for (const r of sessions) {
      const s = mapSession(r)
      const list = out.sessionsByDet.get(s.detachmentId) ?? []
      list.push(s)
      out.sessionsByDet.set(s.detachmentId, list)
    }

    // Resolver names: resolved_by is an auth user id → employees.user_id → full_name (best effort).
    const resolverIds = [...new Set(resolutions.map((r) => str(r.resolved_by)).filter((x): x is string => !!x))]
    const names = new Map<string, string>()
    try {
      const nameRows = await selectAllInChunks<{ user_id: string | null; full_name: string | null }>(resolverIds, (chunk) =>
        admin.from('employees').select('user_id, full_name').in('user_id', chunk))
      for (const n of nameRows) if (n.user_id && n.full_name) names.set(n.user_id, n.full_name)
    } catch (e) {
      // Names are decoration: a failed lookup shows "resolved by" without a name, it does not hide conflicts.
      console.error('[dmc] DAR resolver names failed', e)
    }

    // Newest first across ALL chunks (id breaks a resolved_at tie, newest id first), then group:
    // insertion order keeps each detachment|guard|date history newest-first.
    resolutions.sort((a, b) =>
      Date.parse(String(b.resolved_at)) - Date.parse(String(a.resolved_at)) || String(b.id).localeCompare(String(a.id)))
    for (const r of resolutions) {
      const key = `${String(r.detachment_id)}|${String(r.guard_id)}|${String(r.work_date)}`
      const list = out.resolutionsByKey.get(key) ?? []
      list.push(mapResolution(r, names))
      out.resolutionsByKey.set(key, list)
    }
    return { ...out, error: null }
  } catch (e) {
    console.error('[dmc] DAR context load failed', e)
    return { ...empty(), error: 'Could not load sound-off comparisons for DAR sites.' }
  }
}
