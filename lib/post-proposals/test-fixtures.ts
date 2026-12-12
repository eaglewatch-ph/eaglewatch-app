// lib/post-proposals/test-fixtures.ts — builders for compare/match tests only.
import type { IdofEntry } from '@/types/master-lists'
import { WEEKDAYS, type LivePost, type ShiftFilter, type Weekday } from './types'

let seq = 0
export function livePost(o: Partial<LivePost> & { post_code: string }): LivePost {
  seq++
  return {
    id: o.id ?? `post-${o.post_code}`, post_code: o.post_code, post_name: o.post_name ?? o.post_code,
    display_order: o.display_order ?? seq, shift_filter: (o.shift_filter ?? 'DS') as ShiftFilter,
    command_role: o.command_role ?? null, days_active: o.days_active ?? [...WEEKDAYS],
    post_type: o.post_type ?? 'permanent', is_active: o.is_active ?? true, updated_at: o.updated_at ?? 't0',
    area_id: o.area_id ?? null, area_name: o.area_name ?? null,
    ds_start: o.ds_start ?? null, ds_end: o.ds_end ?? null, ns_start: o.ns_start ?? null, ns_end: o.ns_end ?? null,
  }
}

const K = ['mon','tue','wed','thu','fri','sat','sun'] as const
/** One permanent increase line. `ds`/`ns` = a number for every day, or per-weekday counts. */
export function idofLine(o: {
  ds?: number | Partial<Record<Weekday, number>>; ns?: number | Partial<Record<Weekday, number>>
  start?: string; end?: string | null; postType?: 'permanent' | 'temporary'; requestType?: 'increase' | 'decrease'
}): IdofEntry {
  const row: Record<string, unknown> = {
    id: `idof-${Math.random()}`, detachment_id: 'site', post_assignment: 'General',
    request_type: o.requestType ?? 'increase', shift: 'day', post_type: o.postType ?? 'permanent',
    request_date: null, start_date: o.start ?? '2026-01-01', end_date: o.end ?? null, hours_per_day: 12,
    idof_number: null, idof_type: null, remarks: null, attachment_url: null,
    photo_urls: [], created_at: 't0', created_by: null, flag_missing_data_reason: null,
  }
  WEEKDAYS.forEach((w, i) => {
    const ds = typeof o.ds === 'number' ? o.ds : (o.ds?.[w] ?? 0)
    const ns = typeof o.ns === 'number' ? o.ns : (o.ns?.[w] ?? 0)
    row[`${K[i]}_ds_count`] = ds; row[`${K[i]}_ns_count`] = ns; row[`${K[i]}_count`] = ds + ns
  })
  return row as unknown as IdofEntry
}

/** Eton before-state: DS-01..DS-76 and NS-01..NS-58, daily, permanent. */
export function etonPosts(): LivePost[] {
  const out: LivePost[] = []
  for (let n = 1; n <= 76; n++) {
    const code = `DS-${String(n).padStart(2, '0')}`
    out.push(livePost({ post_code: code, post_name: n === 76 ? 'DS-76 - Station · Taxi Bay' : `${code} - Complex · Post ${n}`,
      shift_filter: 'DS', display_order: n, area_id: n === 76 ? 'area-station' : 'area-complex',
      area_name: n === 76 ? 'Station' : 'Complex' }))
  }
  for (let n = 1; n <= 58; n++) {
    const code = `NS-${String(n).padStart(2, '0')}`
    out.push(livePost({ post_code: code, post_name: `${code} - Complex · Post ${n}`, shift_filter: 'NS',
      display_order: 100 + n, area_id: 'area-complex', area_name: 'Complex' }))
  }
  return out
}
