import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { getSitesBoard } from '@/lib/dashboard/role-home/fetchers/sites-board'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function CoverageHealthCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const access = await requireSupervisorOrAdmin()
  const dets = access.detachments.filter((d) => ctx.detachmentIds.includes(d.id))
  const board = await getSitesBoard(supabase, dets.map((d) => ({ id: d.id, name: d.name })))

  return (
    <CardShell
      cardKey="sup-coverage-health"
      title="Coverage"
      subtitle="understaffed now"
      heroNum={board.understaffedCount}
      severity={board.understaffedCount > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/roster"
    >
      <p className="text-sm text-slate-600">{board.understaffedCount} of {board.total} sites short</p>
    </CardShell>
  )
}
