import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { getSitesBoard } from '@/lib/dashboard/role-home/fetchers/sites-board'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const DOT: Record<string, string> = {
  green: 'bg-emerald-500', amber: 'bg-amber-500', red: 'bg-rose-500', grey: 'bg-slate-300', pooled: 'bg-indigo-400',
}

export default async function SitesBoardCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const access = await requireSupervisorOrAdmin()
  const dets = access.detachments.filter((d) => ctx.detachmentIds.includes(d.id))
  const board = await getSitesBoard(supabase, dets.map((d) => ({ id: d.id, name: d.name })))

  return (
    <CardShell
      cardKey="sup-sites-board"
      title="My Sites"
      subtitle={`${board.understaffedCount} understaffed`}
      heroNum={board.total}
      severity={board.understaffedCount > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/roster"
    >
      {board.sites.length === 0 ? (
        <p className="text-sm text-slate-500">No detachments in scope.</p>
      ) : (
        <ul className="grid grid-cols-2 gap-1.5">
          {board.sites.map((s) => (
            <li key={s.id} className="flex items-center justify-between rounded border border-slate-200 px-2 py-1 text-xs">
              <span className="flex items-center gap-1.5 truncate">
                <span className={`h-2 w-2 shrink-0 rounded-full ${DOT[s.health]}`} />
                <span className="truncate">{s.name}</span>
              </span>
              {s.health === 'pooled' ? (
                <span className="max-w-[55%] truncate pl-1 text-slate-500">Pooled with {s.pooledWith}</span>
              ) : (
                <span className="tabular-nums text-slate-600">{s.onDuty}/{s.authorized}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </CardShell>
  )
}
