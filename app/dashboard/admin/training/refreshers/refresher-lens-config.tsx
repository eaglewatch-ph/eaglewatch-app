// app/dashboard/admin/training/refreshers/refresher-lens-config.tsx
// Server-safe config for the HR "Refreshers" lens (recurring re-certification).
// Mirrors training-dashboard-config.tsx. No 'use client'.
import Link from 'next/link'
import type {
  ColumnDef, MobileFieldsConfig, StatusTaxonomyEntry, QueuePageConfig, MetricCardSpec, SLAMetricConfig,
} from '@/components/admin/queue-page/types'
import type { RefresherDueRow } from '@/lib/training/recert-admin'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// ---------------------------------------------------------------------------
// Overdue-age helper — pure, edge-safe, hydration-stable.
// Uses a server-provided PHT `today` (YYYY-MM-DD) anchored to noon UTC so that
// SSR and client hydration always compute the same value even across a day
// boundary. Returns null when the row is not overdue.
// The aging-bucket THRESHOLDS (≤30 / 31–60 / 61–90 / >90) match the Analytics
// tab's buildRecertAnalytics exactly. The reference instant differs by design:
// this lens (a Client Component) anchors to noon-PHT-today for hydration
// stability, whereas the once-rendered Analytics Server Component uses the exact
// wall-clock now — so a guard within ~12h of a 30/60/90-day boundary can land one
// bucket apart between the two. Overdue-vs-not classification is unaffected; only
// the sub-bucket can differ.
// ---------------------------------------------------------------------------
export function daysOverdue(dueAt: string, today: string): number | null {
  const due = new Date(dueAt).getTime()
  const now = new Date(today + 'T12:00:00Z').getTime() // noon-UTC anchor, hydration-stable // tz-ok
  if (due >= now) return null
  return Math.floor((now - due) / 86_400_000)
}

/** Factory: returns an "Overdue age" ColumnDef keyed to the server-provided
 *  `today` (YYYY-MM-DD).  Called inside RefresherLensClient (a 'use client'
 *  module) so the render fn never crosses the RSC boundary. */
export function overdueAgeColumn(today: string): ColumnDef<RefresherDueRow> {
  return {
    id: 'overdue_age',
    label: 'Overdue age',
    render: (r) => {
      const days = daysOverdue(r.dueAt, today)
      return (
        <span className="text-sm tabular-nums text-slate-600">
          {days !== null ? `${days}d` : '—'}
        </span>
      )
    },
  }
}

// Sections: overdue / due_soon / up_to_date — these ids match RefresherDueRow.recertState.
export const REFRESHER_STATE_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'overdue',    label: 'Overdue',    tone: 'flagged',      selectable: false,
    definition: 'Past the refresher due date — the guard must re-certify this module.' },
  { id: 'due_soon',   label: 'Due soon',   tone: 'pending',      selectable: false,
    definition: 'Refresher due within 14 days.' },
  { id: 'up_to_date', label: 'Up to date', tone: 'acknowledged', selectable: false, defaultCollapsed: true,
    definition: 'Certified and within the refresher window.' },
]

const STATE_LABEL: Record<string, string> = { overdue: 'Overdue', due_soon: 'Due soon', up_to_date: 'Up to date' }
const STATE_TONE: Record<string, string> = {
  overdue: 'bg-orange-100 text-orange-700',
  due_soon: 'bg-amber-100 text-amber-700',
  up_to_date: 'bg-emerald-100 text-emerald-700',
}

// Date-only, PHT, hydration-safe (explicit timeZone; NOT the +T12:00:00Z trick,
// which yields "Invalid Date" on a full timestamp — PR1 gotcha).
function fmtDate(d: string | null): string {
  return d
    ? new Date(d).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
    : '—'
}

export function StatePill({ state }: { state: string }) {
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ${STATE_TONE[state] ?? STATE_TONE.up_to_date}`}>
      {STATE_LABEL[state] ?? state}
    </span>
  )
}

export const refresherLensColumns: ColumnDef<RefresherDueRow>[] = [
  {
    id: 'guard', label: 'Guard', nonHideable: true,
    render: (r) => (
      <div className="min-w-[180px]">
        <Link href={`/dashboard/admin/human-resources/employees/${r.employeeId}`} className={cn('font-medium text-blue-700 hover:underline', TAP_MD, 'inline-flex items-center md:inline')}>
          {r.fullName}
        </Link>
        <div className="font-mono text-xs text-slate-500">{r.guardCode ?? '—'}</div>
      </div>
    ),
    sortable: { key: 'fullName', kind: 'text' },
  },
  {
    id: 'module', label: 'Module',
    render: (r) => <span className="text-sm text-slate-700">{r.moduleTitle}</span>,
    sortable: { key: 'moduleTitle', kind: 'text' },
  },
  {
    id: 'detachment', label: 'Detachment',
    render: (r) => <span className="text-sm text-slate-700">{r.detachmentName ?? '—'}</span>,
    sortable: { key: 'detachmentName', kind: 'text' },
  },
  {
    id: 'client', label: 'Client',
    render: (r) => <span className="text-sm text-slate-700">{r.clientName ?? '—'}</span>,
    sortable: { key: 'clientName', kind: 'text' },
  },
  {
    id: 'completed', label: 'Last certified',
    render: (r) => <span className="text-sm tabular-nums text-slate-600">{fmtDate(r.completedAt)}</span>,
    sortable: { key: 'completedAt', kind: 'date' },
  },
  {
    id: 'due', label: 'Next due',
    render: (r) => (
      <span className="inline-flex items-center gap-1 text-sm tabular-nums text-slate-600">
        {fmtDate(r.dueAt)}
        {r.cadenceSource && r.cadenceSource !== 'module' && (
          <span className="ml-1 rounded bg-indigo-50 px-1 text-[10px] text-indigo-600">{r.cadenceSource === 'client' ? 'client' : 'site'}</span>
        )}
      </span>
    ),
    sortable: { key: 'dueAt', kind: 'date' },
  },
  {
    id: 'state', label: 'State',
    render: (r) => <StatePill state={r.recertState} />,
    sortable: { key: 'recertState', kind: 'text' },
  },
  {
    id: 'enforcement', label: 'Enforcement',
    render: (r) =>
      !r.retroEnforced ? <span className="text-slate-300">—</span>
      : r.wouldLock ? <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">Would lock</span>
      : <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700">Enforced</span>,
  },
]

function buildRefresherMobileFields(): MobileFieldsConfig<RefresherDueRow> {
  return {
    primary: (r) => <span className="font-medium">{r.moduleTitle}</span>,
    secondary: () => null,
    body: (r) => (
      <div className="space-y-1">
        <p className="text-sm">
          <span className="font-mono text-xs text-slate-500">{r.guardCode ?? '—'}</span>
          <span className="text-slate-400"> – </span>
          <Link href={`/dashboard/admin/human-resources/employees/${r.employeeId}`} className={cn('text-blue-600 hover:underline', TAP_MD, 'inline-flex items-center md:inline')}>
            {r.fullName}
          </Link>
        </p>
        <p className="text-xs text-slate-500">{r.detachmentName ?? '—'}</p>
        <p className="text-xs text-slate-500">Last certified {fmtDate(r.completedAt)} · next due {fmtDate(r.dueAt)}</p>
      </div>
    ),
    footer: (r) => (
      <div className="flex items-center gap-2">
        <StatePill state={r.recertState} />
        {r.retroEnforced && (
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${r.wouldLock ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
            {r.wouldLock ? 'Would lock' : 'Enforced'}
          </span>
        )}
      </div>
    ),
  }
}

/** KPI strip: distinct overdue guards, distinct due-soon guards, recurring modules tracked. */
export function buildRefresherMetrics(rows: RefresherDueRow[]): MetricCardSpec[] {
  const overdueGuards = new Set(rows.filter((r) => r.recertState === 'overdue').map((r) => r.employeeId)).size
  const dueSoonGuards = new Set(rows.filter((r) => r.recertState === 'due_soon').map((r) => r.employeeId)).size
  return [
    { label: 'Overdue guards', value: overdueGuards, tone: overdueGuards > 0 ? 'red' : 'neutral' },
    { label: 'Due soon', value: dueSoonGuards, tone: 'yellow' },
    { label: 'Modules tracked', value: rows.length, tone: 'neutral', hint: 'Recurring module certifications' },
  ]
}

export function buildRefresherLensConfig(args: {
  metrics: SLAMetricConfig
  headerAction?: React.ReactNode
  /** Optional per-row actions column (the Nudge button), built client-side so
   *  the onClick handler never crosses the RSC boundary. Appended after the
   *  standard columns — mirrors buildTrainingDashboardConfig. */
  actionsColumn?: ColumnDef<RefresherDueRow>
  /** Optional overdue-age column, built client-side via overdueAgeColumn(today).
   *  Injected after state/enforcement, before actionsColumn. */
  agingColumn?: ColumnDef<RefresherDueRow>
  /** Optional extra filter controls (Track + Client + Overdue-age selects)
   *  injected into the filter bar via FilterBarConfig.extraSlots. Built
   *  client-side. */
  extraSlots?: React.ReactNode
  /** Optional result-summary line ("N of M · filters · Clear"). The chips carry
   *  `onClear` callbacks so clearing a client-applied filter stays instant —
   *  built client-side, so this arg only ever receives already-built data. */
  resultSummary?: QueuePageConfig<RefresherDueRow>['resultSummary']
}): QueuePageConfig<RefresherDueRow> {
  // Build the column list: standard cols → aging (optional) → actions (optional).
  const columns: ColumnDef<RefresherDueRow>[] = [
    ...refresherLensColumns,
    ...(args.agingColumn ? [args.agingColumn] : []),
    ...(args.actionsColumn ? [args.actionsColumn] : []),
  ]
  return {
    title: 'Onboarding & Training',
    subtitle: 'Recurring re-certifications',
    headerAction: args.headerAction,
    storageKey: 'training-refreshers',
    columnControls: true,
    savedViews: true,
    statusTaxonomy: REFRESHER_STATE_TAXONOMY,
    allowedTransitions: {},
    transitionsRequiringReason: new Set<string>(),
    transitionsWithOptionalReason: new Set<string>(),
    columns,
    mobileFields: buildRefresherMobileFields(),
    filterConfig: {
      search: { placeholder: 'Search guard or code…', defaultValue: '' },
      detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
      extraSlots: args.extraSlots,
    },
    metricConfig: args.metrics,
    resultSummary: args.resultSummary,
    onTransition: async () => ({ ok: false as const, error: 'Refresher state is derived and not directly editable.' }),
  }
}
