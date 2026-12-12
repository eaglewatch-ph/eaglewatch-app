// app/dashboard/admin/training/dashboard/training-dashboard-config.tsx
//
// Server-safe config for the HR Training Dashboard queue-page shell.
// No 'use client' — imported by both the client wrapper and for types.

import type { ColumnDef, MobileFieldsConfig, StatusTaxonomyEntry, QueuePageConfig } from '@/components/admin/queue-page/types'
import type { MetricCardSpec, SLAMetricConfig } from '@/components/admin/queue-page/types'
import type { TrainingDashboardRow } from '@/lib/training/dashboard-loader'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// `definition` overrides the tone's generic (movement-domain) tooltip so the
// section pills read correctly for onboarding instead of "Returned to the
// submitter for revision" etc.
export const TRAINING_STATE_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'overdue',  label: 'Overdue / stuck', tone: 'flagged',      selectable: true,
    definition: 'Past the soft deadline or no activity for too long — needs a nudge.' },
  { id: 'due_soon', label: 'Due soon',         tone: 'pending',      selectable: true,
    definition: 'Approaching the soft completion deadline.' },
  { id: 'on_track', label: 'On track',         tone: 'info',         selectable: true,
    definition: 'Enrolled and progressing within the expected window.' },
  { id: 'complete', label: 'Complete',          tone: 'acknowledged', selectable: false, defaultCollapsed: true,
    definition: 'All required modules finished.' },
]

const STATE_LABEL: Record<string, string> = {
  overdue:  'Overdue',
  due_soon: 'Due soon',
  on_track: 'On track',
  complete: 'Complete',
}
// Flat pill tones — match the guard onboarding portal (bg-X-100 / text-X-700),
// not the ring-outline style. Indigo carries the "in-progress / on-track"
// identity; green = complete, amber = due, red = overdue/stuck.
const STATE_TONE: Record<string, string> = {
  overdue:  'bg-red-100 text-red-700',
  due_soon: 'bg-amber-100 text-amber-700',
  on_track: 'bg-indigo-100 text-indigo-700',
  complete: 'bg-green-100 text-green-700',
}

// `nowMs` is server-computed (the page's nowIso, converted once) and
// threaded down — reading Date.now()/new Date() here during render could
// disagree between the SSR pass and the device clock and fail hydration (#418).
function tenure(dateHired: string | null, nowMs: number): string {
  if (!dateHired) return '—'
  const months = Math.max(
    0,
    Math.round((nowMs - new Date(dateHired).getTime()) / (86400_000 * 30.44)),
  )
  if (months < 12) return `${months} mo`
  const y = Math.floor(months / 12)
  const m = months % 12
  return m ? `${y}y ${m}m` : `${y}y`
}

function fmtDate(d: string | null): string {
  return d
    ? new Date(d).toLocaleDateString('en-PH', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone: 'Asia/Manila',
      })
    : '—'
}

function ProgressBar({ row }: { row: TrainingDashboardRow }) {
  const done = row.overallPct >= 100
  return (
    <div className="min-w-[120px]">
      <div
        className="h-2 w-full rounded-full bg-slate-100"
        role="progressbar"
        aria-valuenow={row.overallPct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${row.overallPct}% complete`}
        aria-label={`Training progress for ${row.fullName}`}
      >
        {/* Achievement orange (#EA580C) at 100%, indigo while in progress — mirrors the portal. */}
        <div
          className={`h-2 rounded-full transition-all ${done ? 'bg-orange-500' : 'bg-indigo-600'}`}
          style={{ width: `${row.overallPct}%` }}
        />
      </div>
      <div className="mt-0.5 text-xs tabular-nums text-slate-500">
        {row.overallPct}% · {row.requiredModulesComplete}/{row.requiredModulesTotal} modules
      </div>
    </div>
  )
}

export function StatePill({ state }: { state: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ${STATE_TONE[state] ?? STATE_TONE.on_track}`}
    >
      {STATE_LABEL[state] ?? state}
    </span>
  )
}

function buildTrainingDashboardColumnsList(nowMs: number): ColumnDef<TrainingDashboardRow>[] {
  return [
  {
    id: 'guard',
    label: 'Guard',
    nonHideable: true,
    render: (r) => (
      <div className="min-w-[180px]">
        <div className="font-medium text-slate-900">{r.fullName}</div>
        <div className="font-mono text-xs text-slate-500">{r.guardCode ?? '—'}</div>
      </div>
    ),
    sortable: { key: 'fullName', kind: 'text' },
  },
  {
    id: 'curriculum',
    label: 'Curriculum',
    render: (r) => <span className="text-sm text-slate-700">{r.curriculumName}</span>,
    sortable: { key: 'curriculumName', kind: 'text' },
  },
  {
    id: 'detachment',
    label: 'Detachment',
    render: (r) => <span className="text-sm text-slate-700">{r.detachmentName ?? '—'}</span>,
    sortable: { key: 'detachmentName', kind: 'text' },
  },
  {
    id: 'hired',
    label: 'Hired',
    render: (r) => <span className="text-sm tabular-nums text-slate-600">{fmtDate(r.dateHired)}</span>,
    sortable: { key: 'dateHired', kind: 'date' },
  },
  {
    id: 'tenure',
    label: 'Tenure',
    render: (r) => <span className="text-sm tabular-nums text-slate-600">{tenure(r.dateHired, nowMs)}</span>,
  },
  {
    id: 'onboarding',
    label: 'Onboarding',
    render: (r) => <EmployeeStatusPill status={r.status} />,
  },
  {
    id: 'progress',
    label: 'Progress',
    render: (r) => <ProgressBar row={r} />,
    sortable: { key: 'overallPct', kind: 'number' },
  },
  {
    id: 'last_activity',
    label: 'Last activity',
    render: (r) => (
      <span className="text-sm tabular-nums text-slate-600">{fmtDate(r.lastActivityAt)}</span>
    ),
    sortable: { key: 'lastActivityAt', kind: 'date' },
  },
  {
    id: 'days_stuck',
    label: 'Days stuck',
    // Server-derived (loader) so no Date.now() runs during render — a
    // client-side "now" would differ between SSR and hydration (React #418).
    // Blank for finished enrollments: a completed guard isn't stuck, and a
    // number there would sort them among the real stragglers.
    render: (r) =>
      r.daysStuck == null ? (
        <span className="text-sm text-slate-400">—</span>
      ) : (
        <span
          className={
            r.state === 'overdue'
              ? 'text-sm font-medium tabular-nums text-red-700'
              : 'text-sm tabular-nums text-slate-600'
          }
          title="Days since this guard's last training activity (or since assignment, if never started)"
        >
          {r.daysStuck}
        </span>
      ),
    sortable: { key: 'daysStuck', kind: 'number' },
  },
  {
    id: 'state',
    label: 'State',
    render: (r) => <StatePill state={r.state} />,
    sortable: { key: 'state', kind: 'text' },
  },
  ]
}

// Mobile card layout (top → bottom):
//   Track name (curriculum)        ← primary / title
//   Guard code – Name              ← name hyperlinked (admin surface only)
//   Detachment                     ← hyperlinked (admin surface only)
//   progress bar · status pills
// `canLinkAdmin` gates the links: the destinations live under admin sections
// (human-resources / clients), which a supervisor can't open — so on the
// supervisor surface those render as plain text.
export function buildTrainingDashboardMobileFields(
  canLinkAdmin: boolean,
  audience: 'guards' | 'office' = 'guards',
): MobileFieldsConfig<TrainingDashboardRow> {
  const linkCls = cn('text-blue-600 hover:underline', TAP_MD, 'inline-flex items-center md:inline')
  return {
    primary: (r) => <span className="font-medium">{r.curriculumName}</span>,
    secondary: () => null,
    body: (r) => {
      const name = canLinkAdmin && r.employeeId
        ? <Link href={`/dashboard/admin/human-resources/employees/${r.employeeId}`} className={linkCls}>{r.fullName}</Link>
        : <span className="text-slate-700">{r.fullName}</span>
      const detachment = r.detachmentName == null
        ? <span className="text-slate-400">—</span>
        : canLinkAdmin && r.detachmentId
          ? <Link href={`/dashboard/admin/clients/detachments/${r.detachmentId}`} className={linkCls}>{r.detachmentName}</Link>
          : <span className="text-slate-500">{r.detachmentName}</span>
      return (
        <div className="space-y-1">
          <p className="text-sm">
            {/* Office records carry no guard code — show the name alone rather
                than a leading "— –". */}
            {audience !== 'office' && (
              <>
                <span className="font-mono text-xs text-slate-500">{r.guardCode ?? '—'}</span>
                <span className="text-slate-400"> – </span>
              </>
            )}
            {name}
          </p>
          {audience !== 'office' && <p className="text-xs text-slate-500">{detachment}</p>}
          <ProgressBar row={r} />
        </div>
      )
    },
    footer: (r) => (
      <div className="flex items-center gap-2">
        <EmployeeStatusPill status={r.status} size="sm" />
        <StatePill state={r.state} />
      </div>
    ),
  }
}

export type BuildConfigArgs = {
  title?: string
  subtitle?: string
  headerAction?: React.ReactNode
  metrics: SLAMetricConfig
  actionsColumn?: ColumnDef<TrainingDashboardRow>
  bulkActions?: QueuePageConfig<TrainingDashboardRow>['bulkActions']
  /** Admin surface → mobile-card name/detachment link to admin pages; on the
   *  supervisor surface they render as plain text (routes are admin-gated). */
  canLinkAdmin?: boolean
  /** Module chip row — rendered between the metric strip and the sections. */
  preSectionsSlot?: React.ReactNode
  /** Extra filter-bar controls (the Track dropdown), rendered by FilterBar next
   *  to the detachment picker on desktop and inside the mobile Filters sheet. */
  filterExtraSlots?: React.ReactNode
  /** Per-guard module checklist for the inline row expansion. */
  expandedContent?: QueuePageConfig<TrainingDashboardRow>['expandedContent']
  resultSummary?: QueuePageConfig<TrainingDashboardRow>['resultSummary']
  /** Which cohort is on screen. `office` drops the detachment picker (head-office
   *  training-only records carry no detachment, so the filter could only ever
   *  return nothing) and re-labels the search box. */
  audience?: 'guards' | 'office'
  /** Server render instant (Date.now(), derived once from the page's nowIso)
   *  — the Tenure column must not read the device clock during render, or
   *  the server HTML and the device clock can disagree and fail hydration
   *  (#418). */
  nowMs: number
}

/**
 * Columns for the cohort on screen.
 *
 * The Office staff lens drops **Detachment** (an office training-only record
 * carries none, so the column is permanently "—") and relabels **Guard** →
 * **Name**, since an admin or department manager is not a guard. Everything else
 * — curriculum, progress, last activity, days stuck, state — means the same
 * thing for both cohorts and is shared, so the two lenses can't drift.
 */
function buildColumns(args: BuildConfigArgs): ColumnDef<TrainingDashboardRow>[] {
  const columns = buildTrainingDashboardColumnsList(args.nowMs)
  const base = args.audience === 'office'
    ? columns
        .filter((c) => c.id !== 'detachment')
        .map((c) => (c.id === 'guard'
          ? {
              ...c,
              label: 'Name',
              // No guard code on an office record, so drop the "—" sub-line the
              // guard column renders under every name.
              render: (r: TrainingDashboardRow) => (
                <div className="min-w-[180px] font-medium text-slate-900">{r.fullName}</div>
              ),
            }
          : c))
    : columns
  return args.actionsColumn ? [...base, args.actionsColumn] : base
}

export function buildTrainingDashboardConfig(
  args: BuildConfigArgs,
): QueuePageConfig<TrainingDashboardRow> {
  return {
    title: args.title ?? 'Onboarding & Training',
    subtitle: args.subtitle,
    headerAction: args.headerAction,
    // Per-cohort key: the two lenses show different columns' worth of useful data
    // (no detachment for office staff), so they must not share saved views or
    // hidden-column preferences.
    storageKey: args.audience === 'office' ? 'training-dashboard-office' : 'training-dashboard',
    columnControls: true,
    savedViews: true,
    statusTaxonomy: TRAINING_STATE_TAXONOMY,
    allowedTransitions: {},
    transitionsRequiringReason: new Set<string>(),
    transitionsWithOptionalReason: new Set<string>(),
    columns: buildColumns(args),
    mobileFields: buildTrainingDashboardMobileFields(args.canLinkAdmin ?? false, args.audience),
    filterConfig: args.audience === 'office'
      ? { search: { placeholder: 'Search name…', defaultValue: '' }, extraSlots: args.filterExtraSlots }
      : {
          search: { placeholder: 'Search guard or code…', defaultValue: '' },
          detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
          extraSlots: args.filterExtraSlots,
        },
    metricConfig: args.metrics,
    preSectionsSlot: args.preSectionsSlot,
    expandedContent: args.expandedContent,
    resultSummary: args.resultSummary,
    bulkActions: args.bulkActions,
    onTransition: async () => ({
      ok: false as const,
      error: 'Training state is derived and not directly editable.',
    }),
  }
}
