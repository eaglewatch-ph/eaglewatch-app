import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { buildDdoRecordRows, type DdoRecordInput } from '@/lib/ddo/records'
import SupervisorDdoList, { type RegenDetachment } from './SupervisorDdoList'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Duty Detail Orders' }

type SP = { det?: string; sup?: string; view?: string; client?: string; dets?: string }

export default async function Page({ searchParams }: { searchParams: Promise<SP> }) {
  const params = await searchParams
  const access = await requireSupervisorOrAdminPage()

  // One scope rule for every portal tab (det > sup > view > own sites / dets, narrowed by client).
  const scope = resolveRosterScope(params, access)
  if (!scope.ok) return <EmptyState title={scope.title} body={scope.body} />
  const targetDetIds = scope.scopeIds

  const supabase = await createClient()

  // Scoped DDO records (chunked .in — targetDetIds can exceed the URL limit for admins).
  const ddoRecs = await selectInChunks<DdoRecordInput & { detachment_id: string }>(
    targetDetIds,
    (chunk) =>
      (supabase as any)
        .from('detachment_ddos')
        .select('id, detachment_id, ddo_no, period_start, period_end, period_label, issued_date, voided_at, void_reason, generated_by, generated_at')
        .in('detachment_id', chunk)
        .order('generated_at', { ascending: false })
        .limit(1000),
  )

  // Open regen requests in scope (for the panel's "Requested ✓" state).
  const regenRows = await selectInChunks<{ detachment_id: string }>(
    targetDetIds,
    (chunk) =>
      (supabase as any)
        .from('ddo_regen_requests')
        .select('detachment_id')
        .in('detachment_id', chunk)
        .eq('status', 'open'),
  )
  const regenSet = new Set(regenRows.map((r) => r.detachment_id))

  // Resolve detachment + actor names.
  const detName = new Map<string, string>(access.detachments.map((d) => [d.id, d.name]))
  const nameByDet = Object.fromEntries(targetDetIds.map((id) => [id, detName.get(id) ?? '—']))

  const actorIds = [...new Set(ddoRecs.map((r) => r.generated_by).filter(Boolean))] as string[]
  const profs = actorIds.length
    ? await selectInChunks<{ id: string; full_name: string | null }>(actorIds, (chunk) =>
        (supabase as any).from('profiles').select('id, full_name').in('id', chunk))
    : []
  const nameByActor = Object.fromEntries(profs.map((p) => [p.id, p.full_name ?? '—']))

  const rows = buildDdoRecordRows(ddoRecs, nameByDet, nameByActor)

  // Detachments listed in the regen panel (in-scope, named, with pending flag).
  const detachments: RegenDetachment[] = targetDetIds
    .map((id) => ({ id, name: detName.get(id) ?? '—', regenRequested: regenSet.has(id) }))
    .sort((a, b) => a.name.localeCompare(b.name))

  // The list keeps its site filter and page in state, so a new header pick remounts it.
  return <SupervisorDdoList key={targetDetIds.join()} rows={rows} detachments={detachments} />
}
