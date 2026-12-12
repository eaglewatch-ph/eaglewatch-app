// lib/uir-stats/earliest.ts
// The PHT date the "All" chip on UIR Statistics starts from: the earliest live UIR the viewer
// can see, on either date a basis can anchor on (incident_date for Incident, created_at for
// Submitted; a decision never precedes the submission). Same scope rule as uir_stats_base --
// an SA sees the UIRs of their stores OR detachments -- on the caller's own client, so RLS
// applies on top; never service-role. The id lists go in chunks (CLAUDE.md: no 100+ UUIDs in
// one .in()).
import 'server-only'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { earliestPhtDate } from '@/lib/stats/all-range'
import type { StatsScope } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

const COLUMNS = ['incident_date', 'created_at'] as const
type Col = (typeof COLUMNS)[number]
type Scope = { column: 'store_id' | 'detachment_id'; ids: string[] } | null

async function minOf(supabase: Db, col: Col, scope: Scope): Promise<string | null> {
  let q = supabase.from('guard_uirs').select(col).is('deleted_at', null).not(col, 'is', null)
  if (scope) q = q.in(scope.column, scope.ids)
  const { data, error } = await Promise.resolve(q.order(col, { ascending: true }).limit(1))
  if (error) throw new Error(error.message)
  return ((data ?? []) as Record<string, string | null>[])[0]?.[col] ?? null
}

/** Null when nothing is visible or a read fails: the page then simply shows no All chip. */
export async function loadUirEarliestDate(supabase: Db, scope: StatsScope, today: string): Promise<string | null> {
  try {
    const scopes: Scope[] = scope.storeIds === null && scope.detachmentIds === null
      ? [null]
      : [
          ...chunkIds(scope.storeIds ?? []).map((ids) => ({ column: 'store_id' as const, ids })),
          ...chunkIds(scope.detachmentIds ?? []).map((ids) => ({ column: 'detachment_id' as const, ids })),
        ]
    const stamps = await Promise.all(scopes.flatMap((s) => COLUMNS.map((c) => minOf(supabase, c, s))))
    return earliestPhtDate(stamps, today)
  } catch (e) {
    console.error('[uir-stats] earliest UIR date read failed', { error: e })
    return null
  }
}
