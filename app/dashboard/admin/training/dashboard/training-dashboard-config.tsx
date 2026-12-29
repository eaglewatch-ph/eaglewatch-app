// app/dashboard/admin/training/dashboard/training-dashboard-config.tsx
//
// Per-page configuration of the Training dashboard list: the state sections and the columns (ResponsiveTable columns: the table shows them all
// with the state and the actions pinned right; the phone card takes name / code / chips / fact / main action from the tagged ones and puts the
// rest in Details). Imported only by TrainingDashboardClient, so the render functions never cross an RSC boundary. The page owns every call.

import Link from 'next/link'
import { Bell, Check } from 'lucide-react'
import type { RTColumn } from '@/components/cards/responsive-table'
import type { MobileSortOption } from '@/components/tables/MobileSortSelect'
import type { TrainingDashboardRow } from '@/lib/training/dashboard-loader'
import type { TrainingState } from '@/lib/training/dashboard-state'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { Button } from '@/components/ui/button'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { CertificateLink } from '@/components/training/CertificateLink'
import { PhtDate } from '@/components/datetime/PhtDate'
import { RowTick } from '@/components/admin/list/bulk'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { GuardName, sortHead, type SortOpts } from '../../deployment/accessibility/accessibility-columns'
import TrainingModuleChecklist from './TrainingModuleChecklist'

export const TRAINING_STATE_TAXONOMY: { id: TrainingState; label: string; selectable: boolean; definition: string; empty: string }[] = [
  { id: 'overdue', label: 'Overdue / stuck', selectable: true, definition: 'Past the soft deadline or no activity for too long — needs a nudge.', empty: 'Nobody is overdue or stuck.' },
  { id: 'due_soon', label: 'Due soon', selectable: true, definition: 'Approaching the soft completion deadline.', empty: 'Nobody is due soon.' },
  { id: 'on_track', label: 'On track', selectable: true, definition: 'Enrolled and progressing within the expected window.', empty: 'Nobody is in this list yet.' },
  { id: 'complete', label: 'Complete', selectable: false, definition: 'All required modules finished.', empty: 'Nobody has finished yet.' },
]

const STATE_CHIP: Record<TrainingState, { tone: StatusTone; icon?: 'attention'; label: string }> = {
  overdue: { tone: 'danger', label: 'Overdue' },
  due_soon: { tone: 'warning', icon: 'attention', label: 'Due soon' },
  on_track: { tone: 'info', label: 'On track' },
  complete: { tone: 'success', label: 'Complete' },
}

function StateChip({ state }: { state: TrainingState }) {
  const c = STATE_CHIP[state]
  return <StatusChip tone={c.tone} icon={c.icon}>{c.label}</StatusChip>
}

export const trainingRowId = (r: TrainingDashboardRow) => `${r.employeeId}:${r.curriculumId}`
export const modulesId = (r: TrainingDashboardRow) => `training-modules-${r.employeeId}-${r.curriculumId}`

/** The phone's Sort list: the same columns the table headers sort. Keys are the `?sort=` keys the headers write. */
export function trainingSortOptions(audience: 'guards' | 'office'): MobileSortOption[] {
  return [
    { key: 'fullName', label: audience === 'office' ? 'Name' : 'Guard', kind: 'text' },
    { key: 'curriculumName', label: 'Curriculum', kind: 'text' },
    ...(audience === 'office' ? [] : [{ key: 'detachmentName', label: 'Detachment', kind: 'text' as const }]),
    { key: 'dateHired', label: 'Hired', kind: 'date' },
    { key: 'overallPct', label: 'Progress', kind: 'number' },
    { key: 'lastActivityAt', label: 'Last activity', kind: 'date' },
    { key: 'daysStuck', label: 'Days stuck', kind: 'number' },
  ]
}

// `nowMs` is the server render instant (the page's nowIso): the device clock during render would fail hydration (#418).
function tenure(dateHired: string | null, nowMs: number): string {
  if (!dateHired) return '—'
  const months = Math.max(0, Math.round((nowMs - new Date(dateHired).getTime()) / (86400_000 * 30.44)))
  if (months < 12) return `${months} mo`
  const y = Math.floor(months / 12)
  const m = months % 12
  return m ? `${y}y ${m}m` : `${y}y`
}

const progressText = (r: TrainingDashboardRow) => `${r.overallPct}% · ${r.requiredModulesComplete}/${r.requiredModulesTotal} modules`

function ProgressBar({ row }: { row: TrainingDashboardRow }) {
  return (
    <div className="min-w-[8rem]">
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={row.overallPct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${row.overallPct}% complete`}
        aria-label={`Training progress for ${row.fullName}`}
      >
        <div className={cn('h-2 rounded-full transition-all', row.overallPct >= 100 ? 'bg-success-solid' : 'bg-primary')} style={{ width: `${row.overallPct}%` }} />
      </div>
      <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">{progressText(row)}</div>
    </div>
  )
}

export type NudgeState = 'sending' | 'done' | 'error'

export type TrainingColumnOpts = SortOpts & {
  audience: 'guards' | 'office'
  /** Which names link to their record: only for a viewer who can open that section (others would bounce). */
  links: { employees: boolean; detachments: boolean }
  nowMs: number
  isAdminSurface: boolean
  canNudge: boolean
  nudged: Record<string, NudgeState>
  onNudge: (employeeId: string) => void
  /** Select mode: a tick column on the table, a tick in front of the name on the phone (not on finished rows). */
  bulk: boolean
  /** Which rows are open: the checklist under the table row, the Details of the phone card. */
  expanded: ReadonlySet<string>
  onToggle: (id: string) => void
}

const ticks = (r: TrainingDashboardRow) => r.state !== 'complete'
const tickLabel = (r: TrainingDashboardRow) => `${r.fullName} (${r.curriculumName})`

/** Print and Nudge of one row; null when it has neither. */
function rowActions(r: TrainingDashboardRow, o: TrainingColumnOpts) {
  // Print hands over a finished guard's certificate. Admin surface only (the PDF route is admin-gated), and gated on the ENROLLMENT, not
  // requiredComplete: the route needs status='complete' with a completed_at, and every module can be done before the row flips.
  const canPrint = o.isAdminSurface && r.enrollmentStatus === 'complete' && Boolean(r.completedAt)
  const canNudge = o.canNudge && (r.state === 'overdue' || r.state === 'due_soon')
  if (!canPrint && !canNudge) return null
  const state = o.nudged[r.employeeId]
  const print = canPrint ? (
    <CertificateLink scope="curriculum" id={r.curriculumId} previewAs={r.employeeId} subjectName={`${r.fullName} — ${r.curriculumName}`} label="Print" className="justify-center" />
  ) : null
  const nudge = canNudge ? (
    <Button type="button" variant="outline" className={TAP_MD} disabled={state === 'sending' || state === 'done'} onClick={() => o.onNudge(r.employeeId)}>
      {state === 'done' ? <Check aria-hidden="true" /> : <Bell aria-hidden="true" />}
      {state === 'done' ? 'Nudged' : state === 'sending' ? 'Nudging…' : state === 'error' ? 'Retry' : 'Nudge'}
    </Button>
  ) : null
  return print && nudge ? <div className="flex flex-wrap justify-end gap-2">{print}{nudge}</div> : (nudge ?? print)
}

export function trainingColumnsFor(o: TrainingColumnOpts): RTColumn<TrainingDashboardRow>[] {
  const office = o.audience === 'office'
  const name = (r: TrainingDashboardRow) => <GuardName name={r.fullName} employeeId={r.employeeId} canView={o.links.employees} className="break-words font-medium" />
  return [
    ...(o.bulk ? [{
      id: 'select', label: '', cardLabel: '', thClassName: 'w-10',
      render: (r: TrainingDashboardRow) => (ticks(r) ? <RowTick id={trainingRowId(r)} kind={r.state} label={tickLabel(r)} /> : null),
    }] : []),
    {
      id: 'guard', card: 'name', ...sortHead(office ? 'Name' : 'Guard', 'fullName', o),
      render: (r) => (
        <div className="min-w-[11rem] break-words">
          <div>{name(r)}</div>
          {!office && <div className="font-mono text-xs text-muted-foreground">{r.guardCode ?? '—'}</div>}
        </div>
      ),
      cardRender: (r) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          {o.bulk && ticks(r) && <RowTick id={trainingRowId(r)} kind={r.state} label={tickLabel(r)} />}
          {name(r)}
        </span>
      ),
    },
    // Card-only: the table's Guard cell already shows the code. An office record has none.
    ...(office ? [] : [{ id: 'guard_code', label: 'Guard code', card: 'code' as const, tableHidden: true, render: (r: TrainingDashboardRow) => r.guardCode }]),
    {
      id: 'curriculum', card: 'fact', tdClassName: 'min-w-[9rem]', ...sortHead('Curriculum', 'curriculumName', o),
      render: (r) => <span className="break-words">{r.curriculumName}</span>,
      cardRender: (r) => `${r.curriculumName} · ${progressText(r)}`,
    },
    ...(office ? [] : [{
      id: 'detachment', tdClassName: 'min-w-[14rem]', ...sortHead('Detachment', 'detachmentName', o),
      render: (r: TrainingDashboardRow) => (r.detachmentName == null
        ? <span className="text-muted-foreground">—</span>
        : o.links.detachments && r.detachmentId
          ? <Link href={`/dashboard/admin/clients/detachments/${r.detachmentId}`} className={cn(TAP_MD, 'inline-flex items-center break-words text-link hover:underline md:inline')}>{r.detachmentName}</Link>
          : <span className="break-words">{r.detachmentName}</span>),
    }]),
    // Progress and the wait come before the hire details: they must show on a laptop without scrolling sideways.
    { id: 'progress', ...sortHead('Progress', 'overallPct', o), cardLabel: '', render: (r) => <ProgressBar row={r} /> }, // on the phone it sits in the fact line
    {
      id: 'days_stuck', ...sortHead('Days stuck', 'daysStuck', o),
      // Server-derived; blank for a finished enrollment (a completed guard is not stuck).
      render: (r) => (r.daysStuck == null
        ? <span className="text-muted-foreground">—</span>
        : <span className={cn('tabular-nums', r.state === 'overdue' && 'font-medium text-danger-fg')} title="Days since the last training activity (or since assignment, if never started)">{r.daysStuck}</span>),
    },
    { id: 'last_activity', ...sortHead('Last activity', 'lastActivityAt', o), render: (r) => (r.lastActivityAt ? <PhtDate instant={r.lastActivityAt} className="whitespace-nowrap tabular-nums" /> : '—') },
    { id: 'hired', ...sortHead('Hired', 'dateHired', o), render: (r) => (r.dateHired ? <PhtDate ymd={r.dateHired} className="whitespace-nowrap tabular-nums" /> : '—') },
    { id: 'tenure', label: 'Tenure', render: (r) => <span className="tabular-nums">{tenure(r.dateHired, o.nowMs)}</span> },
    // Card-only: on the table the state chip sits in the pinned last cell.
    { id: 'state_chip', label: 'State', card: 'chip', tableHidden: true, render: (r) => <StateChip state={r.state} /> },
    { id: 'onboarding', label: 'Onboarding', card: 'chip', render: (r) => <EmployeeStatusPill status={r.status} /> },
    {
      id: 'modules', label: 'Modules',
      render: (r) => {
        const open = o.expanded.has(trainingRowId(r))
        return (
          <Button type="button" variant="ghost" className={TAP_MD} aria-expanded={open} aria-controls={open ? modulesId(r) : undefined}
            aria-label={`${open ? 'Hide' : 'Show'} modules for ${r.fullName}`} onClick={() => o.onToggle(trainingRowId(r))}>
            {open ? 'Hide' : 'Show'}
          </Button>
        )
      },
      cardRender: (r) => <TrainingModuleChecklist row={r} />,
    },
    {
      id: 'actions', label: 'State and actions', card: 'mainAction', pinEnd: '12rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="flex flex-col items-end gap-1.5">
          <StateChip state={r.state} />
          {rowActions(r, o)}
        </div>
      ),
      cardRender: (r) => rowActions(r, o),
    },
  ]
}
