// app/dashboard/admin/manhour/crosscheck-trends/actions.ts
'use server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { runCrosscheckTrendQuery } from '@/lib/manhour/crosscheck-trend-query'
import { TYPE_LABELS } from '@/lib/manhour/violation-labels'
import { STATUS_LABELS } from '@/lib/manhour/crosscheck-trend'
import type { GroupBy } from '@/lib/manhour/crosscheck-trend'
import type { TrendFetchArgs, TrendFetchResult } from '@/components/admin/manhour/CrosscheckTrendView'

export async function fetchCrosscheckTrend(args: TrendFetchArgs): Promise<TrendFetchResult> {
  await requireAdminSection('manhour')
  const supabase = await createClient()
  const { numerator, observed } = await runCrosscheckTrendQuery(supabase, {
    from: args.from, to: args.to, violationTypes: args.violationTypes,
    groupBy: args.groupBy, detachmentIds: null, // admin: RLS already returns all
  })
  const labels = await resolveLabels(supabase, args.groupBy, numerator.map((n) => n.group_key))
  return { numerator, observed, labels }
}

// authz-ok: not addressable — its first parameter is a live SupabaseClient, and a
// Flight POST can only carry JSON-serializable arguments, so there is no way to
// construct a working call from outside. Its caller above IS gated. The two
// label-only branches touch no data at all (static TYPE_LABELS / STATUS_LABELS);
// the branches that do read use the client the gated caller handed in.
// ⚠️ If this ever stops taking the client as a parameter, it becomes a real
// endpoint and needs the caller's gate copied onto it.
export async function resolveLabels(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, groupBy: GroupBy, keys: string[],
): Promise<Record<string, string>> {
  const uniq = Array.from(new Set(keys))
  if (groupBy === 'violation_type') return Object.fromEntries(uniq.map((k) => [k, TYPE_LABELS[k] ?? k]))
  if (groupBy === 'status') return Object.fromEntries(uniq.map((k) => [k, STATUS_LABELS[k] ?? k]))
  if (uniq.length === 0) return {}
  if (groupBy === 'detachment') {
    const { data } = await supabase.from('detachments').select('id, name').in('id', uniq)
    return Object.fromEntries((data ?? []).map((d: { id: string; name: string }) => [d.id, d.name]))
  }
  // supervisor → employees.full_name
  const { data } = await supabase.from('employees').select('id, full_name').in('id', uniq)
  return Object.fromEntries((data ?? []).map((e: { id: string; full_name: string }) => [e.id, e.full_name]))
}
