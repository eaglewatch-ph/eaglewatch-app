import type { ReactNode } from 'react'
import Link from 'next/link'
import type { RTColumn } from '@/components/cards/responsive-table'
import { SortButton } from '@/components/tables/SortableTh'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { RowTick } from '@/components/admin/list/bulk'
import { Button } from '@/components/ui/button'
import type { SortState } from '@/lib/queue-page/sort'
import { EmployeeMainAction, EmployeeMenu } from './EmployeeRowActions'
import { employeeRegionLabels } from './search-region-labels'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import ArrivalChip from '@/components/arrival-soundoff/ArrivalChip'
import { EMPLOYEE_TIERS, tierForStatus } from '@/lib/employees/tiers'
import type { EmployeeStatus, EmployeeType } from '@/types/master-lists'
import { daysToYears } from '@/lib/experience/experience'
import { OUTSIDE_YEARS_DISPLAY_MIN } from '@/lib/experience/constants'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export function StatusPill({ status, noticeSequence }: { status: EmployeeStatus; noticeSequence?: number | null }) {
  return <EmployeeStatusPill status={status} noticeSequence={noticeSequence ?? undefined} />
}

/** Flat serializable row passed Server → Client. */
export type EmployeeRow = {
  id: string
  full_name: string | null
  guard_code: string | null
  previous_guard_codes: string[] | null
  rehiredAwol?: boolean
  /** At least one EXPIRED medical doc (APE or Chest PA), non-terminal only. */
  medicalExpired?: boolean
  employee_type: EmployeeType
  /** Guard's role/position label (e.g. "Security Guard", "Detachment Commander").
   *  Used as guard_position when opening the quick-file modal. */
  position: string | null
  status: EmployeeStatus
  is_non_confirming: boolean
  start_date: string | null
  end_date: string | null
  detachment_id: string | null
  awol_notice_sequence: number | null
  detachment_name: string | null
  arrivalOverlay?: import('@/lib/deployment-soundoff/overlay').ArrivalOverlay | null
  /** EW experience in days (guard-only; null for non-guards / no data). */
  experienceEwDays?: number | null
  experienceOutsideDays?: number | null
  experienceHasStart?: boolean
  /** Ranked search only (ungrouped view): an "Exact code match" label row sits above this row. */
  searchExactLabel?: boolean
  /** Ranked search only: a terminal divider row sits above this row; the value is the whole-result count behind it. */
  searchTerminalDivider?: number
  /** Ranked search only: this row's own status is Permanently Inactive, so it renders muted. */
  searchMuted?: boolean
}

/** The guard's detachment, linked to the detachment page when known. */
function DetachmentCell({ row }: { row: EmployeeRow }) {
  if (!row.detachment_name) return <span className="text-muted-foreground">—</span>
  if (!row.detachment_id) return <span className="break-words">{row.detachment_name}</span>
  return (
    <Link
      href={`/dashboard/admin/clients/detachments/${row.detachment_id}`}
      className={cn(TAP_MD, 'inline-flex items-center break-words text-link hover:underline md:inline')}
    >
      {row.detachment_name}
    </Link>
  )
}

/** Flat mode → one section ('all'); grouped mode → the 4 tier sections. Only the ids and titles are used. */
export function employeeSections(grouped: boolean): { id: string; label: string }[] {
  if (!grouped) return [{ id: 'all', label: 'Employees' }]
  return EMPLOYEE_TIERS.map((t) => ({ id: t.id, label: t.label }))
}

/** EW years primary, "+X out" only when outside years clear the display floor, "unknown" when the guard has no usable start date,
 *  "—" for non-guards (no experience row at all). */
function ExperienceCell({ row }: { row: EmployeeRow }) {
  if (row.experienceHasStart === false) return <span className="text-muted-foreground" title="No usable start date">unknown</span>
  if (row.experienceEwDays == null) return <span className="text-muted-foreground">—</span>
  const ew = daysToYears(row.experienceEwDays)
  const out = row.experienceOutsideDays ? daysToYears(row.experienceOutsideDays) : 0
  return (
    <span className="whitespace-nowrap tabular-nums">
      {ew.toFixed(1)} yrs
      {out >= OUTSIDE_YEARS_DISPLAY_MIN && <span className="ml-1 text-xs text-muted-foreground">+{out.toFixed(1)} out</span>}
    </span>
  )
}

const dateCell = (d: string | null) => (d ? <PhtDate ymd={d} className="whitespace-nowrap" /> : <span className="text-muted-foreground">—</span>)

/** The markers that explain why a row matches a facet. Words, not letters: colour never stands alone. */
function Flags({ row }: { row: EmployeeRow }) {
  if (!row.is_non_confirming && !row.rehiredAwol && !row.medicalExpired) return null
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {row.is_non_confirming && <StatusChip tone="warning">Non-Confirming</StatusChip>}
      {row.rehiredAwol && <StatusChip tone="warning" icon="attention">Rehired after AWOL</StatusChip>}
      {row.medicalExpired && <StatusChip tone="danger">Medical expired</StatusChip>}
    </span>
  )
}

/** Ranked search only: the "Exact code match" / terminal-divider labels the old list drew as rows of their own. */
function RegionLabels({ row }: { row: EmployeeRow }) {
  return (
    <>
      {employeeRegionLabels(row).map((l) => (
        <p key={l.kind} data-search-region={l.kind} className="mb-1 break-words text-xs font-semibold uppercase tracking-wide text-muted-foreground">{l.text}</p>
      ))}
    </>
  )
}

function PriorCodes({ row }: { row: EmployeeRow }) {
  if (!row.previous_guard_codes || row.previous_guard_codes.length === 0) return null
  return <div className="break-words text-xs text-muted-foreground">Prior employment codes: {row.previous_guard_codes.join(', ')}</div>
}

export const EMPLOYEE_SORT_OPTIONS = [{ key: 'experience', label: 'Experience', kind: 'number' as const }]
export const detailsId = (id: string) => `employee-details-${id}`

/** The Permanently Inactive tier's rows are never bulk-selectable in the grouped view (a movement cannot apply to them). */
export const employeeTicks = (r: EmployeeRow, grouped: boolean) => !(grouped && tierForStatus(r.status) === 'perm_inactive')

export type EmployeeColumnOpts = {
  canEdit: boolean
  canFileMovement: boolean
  sort: SortState
  onSort: (key: string) => void
  /** Select mode: a tick column on the table, a tick in front of the name on the phone. */
  bulk: boolean
  /** Grouped view: the Permanently Inactive section is never bulk-selectable. */
  grouped: boolean
  expanded: ReadonlySet<string>
  onToggle: (id: string) => void
  /** The row's activity panel: under the row on the table, inside the card's Details on the phone. */
  panel: (r: EmployeeRow) => ReactNode
}

export function employeeColumnsFor(o: EmployeeColumnOpts): RTColumn<EmployeeRow>[] {
  const tick = (r: EmployeeRow) => (employeeTicks(r, o.grouped) ? <RowTick id={r.id} kind={r.status} label={r.full_name ?? 'employee'} /> : null)
  const sorted = o.sort?.key === 'experience'
  return [
    ...(o.bulk ? [{ id: 'select', label: '', cardLabel: '', thClassName: 'w-10', render: tick }] : []),
    {
      id: 'name', label: 'Guard Name', card: 'name',
      tdClassName: 'min-w-[12rem]',
      render: (r) => (
        <div>
          <RegionLabels row={r} />
          <Link href={`/dashboard/admin/human-resources/employees/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center break-words text-sm font-medium text-link hover:underline md:inline')}>
            {r.full_name ?? '—'}
          </Link>
          <div className="break-words text-xs text-muted-foreground">
            <span className="font-mono">{r.guard_code ?? '—'}</span>
            {r.employee_type && <> · {r.employee_type}</>}
          </div>
          <PriorCodes row={r} />
        </div>
      ),
      cardRender: (r) => (
        <div>
          <RegionLabels row={r} />
          <span className="inline-flex flex-wrap items-center gap-2">
            {o.bulk && tick(r)}
            <Link href={`/dashboard/admin/human-resources/employees/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center text-link hover:underline')}>{r.full_name ?? '—'}</Link>
          </span>
          <PriorCodes row={r} />
        </div>
      ),
    },
    { id: 'guard_code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guard_code ?? '—' },
    {
      id: 'status', label: 'Status', card: 'chip',
      render: (r) => (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <StatusPill status={r.status} noticeSequence={r.awol_notice_sequence} />
          <ArrivalChip overlay={r.arrivalOverlay} currentDetachmentId={r.detachment_id} />
        </span>
      ),
    },
    { id: 'flags', label: 'Flags', card: 'chip', hideWhenEmpty: true, render: (r) => <Flags row={r} /> },
    { id: 'detachment', label: 'Detachment', card: 'fact', render: (r) => <DetachmentCell row={r} /> },
    { id: 'start_date', label: 'Start Date', render: (r) => dateCell(r.start_date) },
    { id: 'end_date', label: 'End Date', render: (r) => dateCell(r.end_date) },
    {
      id: 'experience', card: 'field', cardLabel: 'Experience', thAriaSort: sorted ? (o.sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none',
      label: <SortButton label="Experience" active={sorted} dir={sorted ? o.sort!.dir : null} onSort={() => o.onSort('experience')} />,
      render: (r) => <ExperienceCell row={r} />,
    },
    // Desktop: a toggle that opens the row's panel under it. Phone: the panel itself, inside the card's Details (mounted only while open, so it fetches once opened).
    // `o.panel` returns null outside the phone layout, so the hidden card never holds a second copy of the panel (or its id).
    {
      id: 'details', label: 'Details', cardLabel: 'Recent activity',
      cardRender: (r) => {
        const panel = o.expanded.has(r.id) ? o.panel(r) : null
        return panel ? <div id={detailsId(r.id)}>{panel}</div> : null
      },
      render: (r) => {
        const open = o.expanded.has(r.id)
        return (
          <Button type="button" variant="ghost" className={TAP_MD} aria-expanded={open} aria-controls={open ? detailsId(r.id) : undefined}
            aria-label={`${open ? 'Hide' : 'Show'} details for ${r.full_name ?? 'employee'}`} onClick={() => o.onToggle(r.id)}>
            {open ? 'Hide' : 'Show'}
          </Button>
        )
      },
    },
    {
      id: 'actions', label: 'Actions', card: 'mainAction', pinEnd: '16rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="flex items-center justify-end gap-2">
          <EmployeeMainAction row={r} />
          <EmployeeMenu row={r} canEdit={o.canEdit} canFileMovement={o.canFileMovement} />
        </div>
      ),
      cardRender: (r) => <EmployeeMainAction row={r} />,
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: (r) => <EmployeeMenu row={r} canEdit={o.canEdit} canFileMovement={o.canFileMovement} /> },
  ]
}
