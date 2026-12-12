import { notFound } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import GenerateDdoForm from './GenerateDdoForm'
import DdoHistoryTable, { type DdoHistoryRow } from './DdoHistoryTable'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Generate Duty Detail Order' }

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const access = await requireAdminSection('clients') // view gate (redirects if denied)
  // generateDetachmentDdo / voidDetachmentDdo need Clients edit; viewers get history + re-print only.
  const canEdit = canEditSection(access, 'clients')
  const { id } = await params
  const supabase = await createClient()

  const { data: det } = await (supabase as any)
    .from('detachments').select('id, name, status').eq('id', id).maybeSingle()
  if (!det) notFound()

  const { count: guardCount } = await (supabase as any)
    .from('employees')
    .select('id', { count: 'exact', head: true })
    .eq('detachment_id', id)
    .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)

  const { data: ddosRaw } = await (supabase as any)
    .from('detachment_ddos')
    .select('id, ddo_no, period_start, period_end, period_label, guard_count, voided_at, void_reason, generated_by, generated_at')
    .eq('detachment_id', id)
    .order('generated_at', { ascending: false })
    .limit(200)
  const ddos = (ddosRaw ?? []) as (DdoHistoryRow & { period_start: string; period_end: string })[]

  // Resolve generated_by → name (batched).
  const actorIds = [...new Set(ddos.map((d) => d.generated_by).filter(Boolean))] as string[]
  const profs = actorIds.length
    ? await selectInChunks<{ id: string; full_name: string | null }>(actorIds, (chunk) =>
        (supabase as any).from('profiles').select('id, full_name').in('id', chunk))
    : []
  const nameById = Object.fromEntries(profs.map((p) => [p.id, p.full_name ?? '—']))

  // "Current" = newest non-voided record per period.
  const currentIds: string[] = []
  const seenPeriods = new Set<string>()
  for (const d of ddos) {
    if (d.voided_at) continue
    const key = `${d.period_start}_${d.period_end}`
    if (seenPeriods.has(key)) continue
    seenPeriods.add(key)
    currentIds.push(d.id)
  }

  const todayMonth = getRequestTodayPHT().slice(0, 7)

  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6 space-y-6">
      <BreadcrumbName value={id} label={det.name} />
      <div>
        <p className="text-xs uppercase tracking-wide text-gray-500">Duty Detail Order</p>
        <h1 className="text-2xl font-bold text-gray-900">{det.name ?? '(unnamed detachment)'}</h1>
      </div>

      {canEdit && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-gray-700">Generate a new DDO</h2>
          <GenerateDdoForm detachmentId={id} defaultIssueDate={getRequestTodayPHT()} defaultMonth={todayMonth} guardCount={guardCount ?? 0} />
        </section>
      )}

      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-gray-700">History</h2>
        <DdoHistoryTable detachmentId={id} rows={ddos} nameById={nameById} currentIds={currentIds} canEdit={canEdit} />
      </section>
    </div>
  )
}
