import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { buildDdoRecordRows, type DdoRecordInput } from '@/lib/ddo/records'
import SupervisorDdoList, { type RegenDetachment } from './SupervisorDdoList'
import EmptyState from '@/components/supervisors-portal/EmptyState'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Duty Detail Orders' }

type SP = { det?: string; sup?: string; view?: string; client?: string }

export default async function Page({ searchParams }: { searchParams: Promise<SP> }) {
  const params = await searchParams
  const access = await requireSupervisorOrAdminPage()

  const detId = params.det ?? null
  const supId = (access.isAdmin ? params.sup : null) ?? null
  const viewingAsOfficerId = access.isAdmin && params.view && params.view !== 'supervisor' ? params.view : null

  // Scope ladder — identical precedence to manhour-deviation.
  let targetDetIds: string[]
  if (detId) {
    if (!access.detachmentIds.includes(detId)) {
      return <EmptyState title="Access denied" body="You don't have access to this detachment." />
    }
    targetDetIds = [detId]
  } else if (supId) {
    const supEntry = access.supervisors?.find((s) => s.id === supId)
    targetDetIds = (supEntry?.detachmentIds ?? []).filter((id) => access.detachmentIds.includes(id))
    if (!targetDetIds.length) return <EmptyState title="No detachments found" body="This supervisor has no assigned detachments." />
  } else if (viewingAsOfficerId) {
    const officer = access.supervisors?.find((s) => s.id === viewingAsOfficerId)
    let ofDets = (officer?.detachmentIds ?? []).filter((id) => access.detachmentIds.includes(id))
    if (params.client) {
      const clientSet = new Set(access.detachments.filter((d) => d.clientId === params.client).map((d) => d.id))
      ofDets = ofDets.filter((id) => clientSet.has(id))
    }
    if (!ofDets.length) return <EmptyState title="No detachments found" body="This officer has no detachments under the selected client." />
    targetDetIds = ofDets
  } else if (!access.isAdmin && access.isSupervisor && access.detachmentIds.length > 0) {
    targetDetIds = access.detachmentIds
  } else {
    return <EmptyState title="Pick a detachment" body={access.isAdmin ? 'Choose a supervisor or detachment from the header.' : 'Choose one of your assigned detachments from the header.'} />
  }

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

  return <SupervisorDdoList rows={rows} detachments={detachments} />
}
