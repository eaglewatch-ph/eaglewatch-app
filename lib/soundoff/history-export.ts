// lib/soundoff/history-export.ts
//
// "Export CSV" on the guard Sound-off History page: every RAW guard_soundoffs row
// (one per start / end / day-off event — not the page's paired sessions) matching the
// page's own filters. Scope + filters come from lib/soundoff/history-filter.ts, the
// same module the page uses. Unlike the page — which shows the newest 1,500 events —
// the export pages ALL rows in the (bounded) window. Pure mapping below the loader.
import { exportMediaLink } from '@/lib/storage/media-href'
import { toCsv, type CsvColumn } from '@/lib/csv'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { applySoundoffWindow } from '@/lib/soundoff/history-filter'

/**
 * The first block is what the page selects; photo_source (20260505140000) and
 * edit_reason_code / edit_reason_detail (20260430082133) are read by the DTR page
 * from the same table; photo_lost_at (20261009113000) must be applied before
 * code selecting it deploys.
 */
export const SOUNDOFF_EXPORT_SELECT = `
  id, type, shift, hours_rendered, photo_url, photo_lost_at, photo_lost_reason, photo_source, latitude, longitude,
  submitted_at, detachment_id, guard_id, edit_reason_code, edit_reason_detail,
  employees!guard_id(full_name, guard_code),
  detachments!detachment_id(name, client_id)
`

export type SoundoffExportRow = {
  id: string
  type: string
  shift: string | null
  hours_rendered: number | string | null
  photo_url: string | null
  photo_lost_at?: string | null
  photo_lost_reason?: string | null
  photo_source: string | null
  latitude: number | null
  longitude: number | null
  submitted_at: string
  detachment_id: string
  guard_id: string
  edit_reason_code: string | null
  edit_reason_detail: string | null
  employees: { full_name: string | null; guard_code: string | null } | null
  detachments: { name: string | null; client_id: string | null } | null
}

export function soundoffExportColumns(clientNameById: ReadonlyMap<string, string>, appOrigin = ''): CsvColumn<SoundoffExportRow>[] {
  return [
    { header: 'Submitted At', accessor: (r) => formatPhtDateTime(r.submitted_at, 'mediumSeconds', { fallback: '' }) },
    { header: 'Guard Code', accessor: (r) => r.employees?.guard_code ?? '' },
    { header: 'Guard Name', accessor: (r) => r.employees?.full_name ?? '' },
    { header: 'Client', accessor: (r) => (r.detachments?.client_id ? clientNameById.get(r.detachments.client_id) ?? '' : '') },
    { header: 'Detachment', accessor: (r) => r.detachments?.name ?? '' },
    { header: 'Type', accessor: (r) => r.type },
    { header: 'Shift', accessor: (r) => r.shift ?? '' },
    { header: 'Hours Rendered', accessor: (r) => r.hours_rendered ?? '' },
    { header: 'Latitude', accessor: (r) => r.latitude ?? '' },
    { header: 'Longitude', accessor: (r) => r.longitude ?? '' },
    // A public link goes out as stored; the app's own link is made absolute, so it opens from the file.
    { header: 'Photo URL', accessor: (r) => (r.photo_lost_at ? 'Photo no longer available' : exportMediaLink(r.photo_url, appOrigin) ?? '') },
    { header: 'Photo Source', accessor: (r) => r.photo_source ?? '' },
    { header: 'Edited', accessor: (r) => [r.edit_reason_code, r.edit_reason_detail].filter((x) => !!x).join(': ') },
  ]
}

/** Newest first, like the page; id breaks ties so reruns diff cleanly. */
export function sortSoundoffExportRows(rows: readonly SoundoffExportRow[]): SoundoffExportRow[] {
  return [...rows].sort((a, b) => b.submitted_at.localeCompare(a.submitted_at) || a.id.localeCompare(b.id))
}

export function buildSoundoffCsv(
  rows: readonly SoundoffExportRow[],
  clientNameById: ReadonlyMap<string, string>,
  appOrigin = '',
): string {
  return toCsv(soundoffExportColumns(clientNameById, appOrigin), sortSoundoffExportRows(rows))
}

/**
 * ALL non-deleted sound-offs in the window for `detachmentIds` (null = every
 * detachment: an unfiltered admin). Chunked over the id list and paged past the
 * 1,000-row cap; THROWS on a query error so a short file never passes for a full one.
 */
export async function loadSoundoffExportRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentIds: string[] | null,
  window: { from: string; to: string },
): Promise<SoundoffExportRow[]> {
  // Fresh builder per call — Supabase builders are single-use.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const base = (): any =>
    applySoundoffWindow(
      supabase
        .from('guard_soundoffs')
        .select(SOUNDOFF_EXPORT_SELECT)
        .is('deleted_at', null)
        .order('submitted_at', { ascending: false }),
      window.from,
      window.to,
    )
  if (detachmentIds === null) return fetchAllRows<SoundoffExportRow>(base)
  return selectAllInChunks<SoundoffExportRow>(detachmentIds, (chunk) => base().in('detachment_id', chunk))
}

export async function loadClientNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
): Promise<Map<string, string>> {
  const rows = await fetchAllRows<{ id: string; name: string | null }>(() =>
    supabase.from('clients').select('id, name'))
  return new Map(rows.map((r) => [r.id, r.name ?? '']))
}
