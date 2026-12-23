// lib/offline/seed-readers.ts
// Browser-anon bulk readers + cached-row mappers for the offline picker cache
// (spec §7.1). Client-importable (no 'use server'): seeding runs in the page
// when ONLINE, via the browser anon client (RLS allows authenticated SELECT on
// both tables) — NOT the 'use server' search fns. Types/mappers live here (not
// picker-cache.ts) so picker-cache + offline-search can import them without a
// cycle.

import { createClient } from '@/lib/supabase/client'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import type { DetachmentSearchResult } from '@/lib/detachment-search'
import type { EmployeeSearchResult } from '@/lib/employee-search'

// Cached rows = the picker's result shape + the IDB index property (name_lc)
// + the extra fields the offline search needs to reproduce server filtering
// (detachment client scoping, employee type / previous-code matching).
export type CachedDetachment = DetachmentSearchResult & {
  name_lc: string
  client_id: string | null
  /** Site coordinates, so the guard sound-off form's wrong-store GPS warning
   *  still works offline. OPTIONAL because a cache seeded before this shipped
   *  genuinely has neither field — the distance helper reads that as "can't
   *  tell" and stays quiet until the next reseed, rather than mis-measuring. */
  latitude?: number | null
  longitude?: number | null
}

export type CachedEmployee = EmployeeSearchResult & {
  name_lc: string
  employee_type: string | null
  previous_guard_codes: string[] | null
  /** OPTIONAL: a cache seeded before this shipped has no such field. Searches that exclude placeholders
   *  drop such a row, and the seeder refreshes that roster without waiting out its throttle. */
  is_placeholder?: boolean
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toCachedDetachment(r: any): CachedDetachment {
  const name: string = r.name ?? ''
  return {
    id: r.id,
    name,
    name_lc: name.toLowerCase(),
    city: r.city ?? null,
    area: r.area ?? null,
    status: r.status ?? null,
    client_id: r.client_id ?? null,
    client_name: r.clients?.name ?? null,
    latitude: typeof r.latitude === 'number' ? r.latitude : null,
    longitude: typeof r.longitude === 'number' ? r.longitude : null,
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toCachedEmployee(r: any): CachedEmployee {
  const full_name: string = r.full_name ?? ''
  return {
    id: r.id,
    full_name,
    name_lc: full_name.toLowerCase(),
    position: r.position ?? null,
    guard_code: r.guard_code ?? null,
    status: r.status ?? null,
    photo_url: r.photo_url ?? null,
    detachment_id: r.detachment_id ?? null,
    detachment_name: r.detachments?.name ?? null,
    employee_type: r.employee_type ?? null,
    previous_guard_codes: r.previous_guard_codes ?? null,
    is_placeholder: r.is_placeholder === true,
  }
}

// All non-terminated detachments (~600 rows × ~7 fields ≈ ~50 KB). No per-user
// scoping — the online search has none either. Returns [] on any error (the
// caller treats [] as "skip this refresh", keeping a prior good cache).
export async function fetchDetachmentsForCache(): Promise<CachedDetachment[]> {
  try {
    const supabase = createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('detachments')
      .select('id, name, city, area, status, client_id, latitude, longitude, clients(name)')
      .neq('status', 'terminated')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return ((data ?? []) as any[]).map(toCachedDetachment)
  } catch {
    return []
  }
}

// Guards scoped to the user's accessible detachments (SA ~10–20 dets → ~200–500
// rows, <100 KB). Chunked at 40 ids per request to stay well under PostgREST's
// URL-length ceiling (CLAUDE.md rule). Excludes the 5 inactive statuses, same
// as the default operational picker. detachments!detachment_id(name) embed
// (employees has two FKs to detachments). Returns [] on error.
export async function fetchEmployeesForCache(detachmentIds: string[]): Promise<CachedEmployee[]> {
  if (detachmentIds.length === 0) return []
  try {
    const supabase = createClient()
    const CHUNK = 40
    const out: CachedEmployee[] = []
    for (let i = 0; i < detachmentIds.length; i += CHUNK) {
      const chunk = detachmentIds.slice(i, i + CHUNK)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data } = await (supabase as any)
        .from('employees')
        .select(
          'id, full_name, position, guard_code, status, photo_url, detachment_id, employee_type, previous_guard_codes, is_placeholder, detachments!detachment_id(name)',
        )
        .in('detachment_id', chunk)
        .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of (data ?? []) as any[]) out.push(toCachedEmployee(r))
    }
    return out
  } catch {
    return []
  }
}
