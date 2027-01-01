import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { canEditSection } from '@/lib/admin-rbac/access'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadDdoDashboard } from '@/lib/ddo/dashboard-data'
import {
  filterDdoRows, sortDdoRows, summarizeDdoCounts, parseEmailPauseParam, parseAutoEmailParam,
  type DdoDashboardFilter, type DdoStatus,
} from '@/lib/ddo/dashboard'
import DdoCommandCenter, { type RunRow } from './DdoCommandCenter'
import { isDdoEmailPaused } from '@/lib/ddo/settings'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Duty Detail Order' }

type SP = {
  status?: string; client?: string; area?: string; q?: string; email?: string; autoemail?: string
  page?: string; per_page?: string
}

export default async function Page({ searchParams }: { searchParams: Promise<SP> }) {
  // Before loadDdoDashboard, which reads contact details with the service role (it also serves a cron, so the gate is here).
  await requireAdmin()
  const access = await requireAdminSection('materials')
  const canEdit = canEditSection(access, 'materials')

  const sp = await searchParams
  const supabase = await createClient()
  const { today, dueDay, rows, clients, areas } = await loadDdoDashboard(supabase)
  const emailPaused = await isDdoEmailPaused(supabase)

  const filter: DdoDashboardFilter = {
    status: (sp.status as DdoStatus | 'all') || 'all',
    client: sp.client || undefined,
    area: sp.area || undefined,
    q: sp.q || undefined,
    emailPaused: parseEmailPauseParam(sp.email),
    autoEmail: parseAutoEmailParam(sp.autoemail),
  }
  const counts = summarizeDdoCounts(rows) // global picture (not filtered)
  const filtered = sortDdoRows(filterDdoRows(rows, filter))

  const page = Math.max(1, parseInt(sp.page ?? '1', 10) || 1)
  const perPage = Math.max(5, parseInt(sp.per_page ?? '25', 10) || 25)
  const total = filtered.length
  const pageRows = filtered.slice((page - 1) * perPage, page * perPage)

  // Recent bulk runs + resolve actor names.
  const { data: runData } = await (supabase as any)
    .from('ddo_bulk_runs')
    .select('id, actor_id, run_type, scope_label, generated_count, skipped_count, failed_count, ddo_ids, created_at')
    .order('created_at', { ascending: false })
    .limit(20)
  const runRowsRaw = (runData ?? []) as any[]
  const actorIds = [...new Set(runRowsRaw.map((r) => r.actor_id).filter(Boolean))]
  const nameById = new Map<string, string>()
  if (actorIds.length > 0) {
    const { data: profs } = await (supabase as any).from('profiles').select('id, full_name').in('id', actorIds)
    for (const p of (profs ?? []) as any[]) nameById.set(p.id, p.full_name ?? '')
  }
  const runs: RunRow[] = runRowsRaw.map((r) => ({
    id: r.id,
    actorName: r.actor_id ? (nameById.get(r.actor_id) || null) : null,
    runType: r.run_type,
    scopeLabel: r.scope_label,
    generatedCount: r.generated_count,
    skippedCount: r.skipped_count,
    failedCount: r.failed_count,
    ddoIds: (r.ddo_ids ?? []) as string[],
    createdAt: r.created_at,
  }))

  const missingCount = counts.due + counts.overdue
  const emailableCount = rows.filter((r) => r.currentDdoId).length

  return (
    <DdoCommandCenter
      rows={pageRows}
      counts={counts}
      total={total}
      page={page}
      perPage={perPage}
      filter={filter}
      clients={clients}
      areas={areas}
      canEdit={canEdit}
      missingCount={missingCount}
      emailableCount={emailableCount}
      emailPaused={emailPaused}
      runs={runs}
      today={today}
      dueDay={dueDay}
    />
  )
}
