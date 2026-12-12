// lib/dashboard/health/cards/dar-flexible-pool-compute.ts
// Async half of the DAR Flexible Pool card (§3.8). Split from the pure builder
// because listDarRows imports lib/supabase/server (next/headers) — see the
// header comment in dar-flexible-pool.ts.
//
// Mismatch reuses listDarRows wholesale: it already runs the canonical
// countActivePool + classifyMismatch + authorizedGdsForDate pipeline per
// enrolled detachment. Heavier than a typical card compute, but it runs once
// per dashboard request (cache()'d getHealthCard), streams under its own
// Suspense, and degrades independently via Promise.allSettled.

import { listDarRows } from '@/lib/dar/list-dar-rows'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DarFlexiblePoolData } from '../types'
import { buildDarFlexiblePool, type CoverageRowWithNames } from './dar-flexible-pool'

export async function computeDarFlexiblePool(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<DarFlexiblePoolData> {
  try {
    const [coverageRes, darRows] = await Promise.all([
      // Explicit FK hints: covering_employee_id → employees,
      // detachment_id → detachments (matches detachments/[id]/page.tsx).
      (ctx.supabase as any)
        .from('dar_supervisor_coverage')
        .select(
          'id, detachment_id, covering_employee_id, covering_from, covering_until, revoked_at, ' +
          'employees!covering_employee_id(full_name), detachments!detachment_id(name)',
        )
        .is('revoked_at', null)
        .lte('covering_from', ctx.today)
        .gte('covering_until', ctx.today),
      listDarRows({ date: ctx.today, today: ctx.today, enrollmentFilter: 'enrolled-only' }),
    ])
    if (coverageRes.error) throw coverageRes.error

    // SQL pre-filters for cheapness; isCovering() inside the builder remains
    // the authoritative gate (invariant #13).
    const coverageRows: CoverageRowWithNames[] = (coverageRes.data ?? []).map((r: any) => ({
      id: r.id,
      detachment_id: r.detachment_id,
      covering_employee_id: r.covering_employee_id,
      covering_from: r.covering_from,
      covering_until: r.covering_until,
      revoked_at: r.revoked_at,
      supervisor_name: r.employees?.full_name ?? null,
      detachment_name: r.detachments?.name ?? null,
    }))

    return { ...buildDarFlexiblePool(coverageRows, darRows, ctx.today), asOfMs: Date.now() }
  } catch {
    return {
      unavailable: true,
      asOfMs: Date.now(),
      supervisorsCovering: 0,
      detachmentsCovered: 0,
      coverageItems: [],
      coverageTotal: 0,
      mismatchCount: 0,
      enrolledCount: 0,
    }
  }
}
