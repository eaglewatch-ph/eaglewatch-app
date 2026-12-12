import { cn } from '@/lib/utils'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { DisciplineKpis } from './lib/types'

function Card(props: { title: string; value: string | number; hint?: string; severity?: 'ok' | 'warn' | 'danger'; children?: React.ReactNode; titleHelp?: string }) {
  const sev = props.severity ?? 'ok'
  return (
    <div className={cn(
      'rounded-xl border bg-white p-4 flex flex-col gap-1',
      sev === 'danger' && 'border-rose-300 bg-rose-50',
      sev === 'warn' && 'border-amber-300 bg-amber-50',
      sev === 'ok' && 'border-gray-200',
    )}>
      <div className="text-xs font-medium text-gray-500" title={props.titleHelp}>{props.title}</div>
      <div className={cn('text-2xl font-semibold tabular-nums',
        sev === 'danger' ? 'text-rose-700' : sev === 'warn' ? 'text-amber-700' : 'text-gray-900')}>
        {props.value}
      </div>
      {props.hint && <div className="text-xs text-gray-500">{props.hint}</div>}
      {props.children}
    </div>
  )
}

export function KpiBand({ kpis, months }: { kpis: DisciplineKpis; months: number }) {
  const awaitingHint = kpis.needsActionAwaitingIas > 0 ? ` · ${kpis.needsActionAwaitingIas} awaiting IAS form` : ''
  const deltaUp = kpis.deltaCount > 0
  const deltaLabel = kpis.prevWindow === 0
    ? '—'
    : `${deltaUp ? '+' : ''}${kpis.deltaCount} (${deltaUp ? '+' : ''}${kpis.deltaPct}%)`
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <Card
        title="Needs action"
        value={kpis.needsAction}
        severity={kpis.needsAction > 0 ? 'danger' : 'ok'}
        hint={`${kpis.needsActionStalled} stalled > 2 days${awaitingHint}`}
        titleHelp="All-time open discipline work. The stalled count matches the admin-dashboard anomaly (non-voided IAS with no action, filed more than 2 days ago)."
      >
        {/* Gap C — deep-link the stalled count into the workbench's new stalled filter.
            Plain anchor (full nav) so CaseExplorer remounts and seeds ?status=stalled. */}
        {kpis.needsActionStalled > 0 && (
          <a
            href="/dashboard/admin/discipline-cases?status=stalled"
            className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-rose-700 hover:underline')}
          >
            View {kpis.needsActionStalled} stalled →
          </a>
        )}
      </Card>
      <Card title={`New cases · ${months}mo`} value={kpis.newCasesWindow}
        hint={`Deviation ${kpis.newCasesDeviation} · RBTD ${kpis.newCasesRbtd}`}>
        <div className="mt-1"><TrendSparkline points={kpis.newCasesSparkline} color="text-indigo-500" /></div>
      </Card>
      <Card title={`Actioned · ${months}mo`} value={kpis.actionedWindow}
        hint={`${kpis.actionedPct}% of windowed cases`}
        titleHelp="Cases filed in the window that now carry a recorded action. Counted by filed-date cohort (action_taken has no timestamp)." />
      <Card title="Vs previous window" value={deltaLabel}
        severity={kpis.prevWindow > 0 ? (deltaUp ? 'danger' : 'ok') : 'ok'}
        hint={`Previous: ${kpis.prevWindow}`} />
    </div>
  )
}
