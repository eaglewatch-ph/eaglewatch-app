import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { buildImportPlan } from './diff'
import { normalizeSite, resolveSites } from './match'
import { expandRows } from './normalize'
import type { DetachmentLite, ExistingIdofEntry, IdofImportPlan, SheetRow } from './types'

const ENTRY_COLS =
  'id, detachment_id, request_type, shift, post_type, start_date, end_date, hours_per_day, ' +
  'mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, sun_ds_count, ' +
  'mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count, sun_ns_count, ' +
  'idof_number, idof_type, remarks, reported_by, reported_date, received_by, received_date, ' +
  'accounting_informed_at, import_row_ref'

// PostgREST caps responses at 1000 rows; idof_entries passes 1000 after the
// backfill, so every full-table read pages explicitly.
async function fetchAll<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999)
    if (error) throw new Error(error.message)
    out.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  return out
}

// Single source of truth for planning: used by the preview action AND re-run
// by the commit action against the live DB (the client's plan is display-only).
export async function buildPlanFromRows(rows: SheetRow[]): Promise<IdofImportPlan> {
  const admin = createAdminClient()
  const [detachments, aliasRows, entries] = await Promise.all([
    fetchAll<DetachmentLite>((from, to) =>
      (admin as any).from('detachments').select('id, name, status, area').order('id').range(from, to),
    ),
    fetchAll<{ site_name_norm: string; detachment_id: string }>((from, to) =>
      (admin as any).from('idof_import_aliases').select('site_name_norm, detachment_id').order('site_name_norm').range(from, to),
    ),
    fetchAll<ExistingIdofEntry>((from, to) =>
      (admin as any).from('idof_entries').select(ENTRY_COLS).order('id').range(from, to),
    ),
  ])
  const aliases: Record<string, string> = {}
  for (const a of aliasRows) aliases[a.site_name_norm] = a.detachment_id

  const items = expandRows(rows)
  const resolutions = resolveSites([...new Set(items.map((i) => i.site))], detachments, aliases)
  return buildImportPlan(items, resolutions, entries)
}

export { normalizeSite }
