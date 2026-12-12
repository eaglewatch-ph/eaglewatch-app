// lib/dashboard/website-funnel/load.ts
import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { computeFunnelSummary } from './compute'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import type { FunnelRow, FunnelSummary } from './types'

const CAP = 5000

async function resolveNames(
  supabase: any, summary: FunnelSummary,
  table: 'detachments' | 'employees', nameCol: 'name' | 'full_name',
): Promise<void> {
  const ids = [...new Set(summary.loopRefs.map((r) => r.targetId).filter(Boolean))]
  if (ids.length === 0) return
  const rows = await selectInChunks<{ id: string; [k: string]: string }>(
    ids,
    (part) => supabase.from(table).select(`id, ${nameCol}`).in('id', part),
  )
  const map = new Map<string, string>()
  for (const r of rows) map.set(r.id, r[nameCol])
  for (const ref of summary.loopRefs) ref.targetName = map.get(ref.targetId) ?? null
}

/**
 * Funnel analytics for both pipelines. cache()'d so both cards (windowDays
 * undefined → all-time) share one fetch per request; the analytics page calls
 * with an explicit windowDays.
 */
export const getWebsiteFunnels = cache(async (windowDays: number | null = null): Promise<{
  sales: FunnelSummary
  recruitment: FunnelSummary
}> => {
  const supabase = (await createClient()) as any
  const nowMs = Date.now()

  const [inq, app] = await Promise.all([
    supabase.from('website_inquiries')
      .select('id, created_at, status, company, assigned_to, meta')
      .order('created_at', { ascending: false }).limit(CAP),
    supabase.from('website_applications')
      .select('id, created_at, status, full_name, assigned_to, meta')
      .order('created_at', { ascending: false }).limit(CAP),
  ])

  const salesRows: FunnelRow[] = (inq.data ?? []).map((r: any) => ({
    id: r.id, createdAtMs: Date.parse(r.created_at), status: r.status,
    name: r.company || '(no company)', assignedTo: r.assigned_to ?? null, meta: r.meta ?? {},
  }))
  const recRows: FunnelRow[] = (app.data ?? []).map((r: any) => ({
    id: r.id, createdAtMs: Date.parse(r.created_at), status: r.status,
    name: r.full_name || '(no name)', assignedTo: r.assigned_to ?? null, meta: r.meta ?? {},
  }))

  const sales = computeFunnelSummary(salesRows, { kind: 'sales', windowDays, nowMs })
  const recruitment = computeFunnelSummary(recRows, { kind: 'recruitment', windowDays, nowMs })

  await Promise.all([
    resolveNames(supabase, sales, 'detachments', 'name'),
    resolveNames(supabase, recruitment, 'employees', 'full_name'),
  ])

  return { sales, recruitment }
})
