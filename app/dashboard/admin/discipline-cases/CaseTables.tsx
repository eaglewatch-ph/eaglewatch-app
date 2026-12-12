'use client'

import { deriveCaseStatus, formatCaseDate } from './lib/case-status'
import { StatusPill, SourceChip } from './CaseBadges'
import { FilterLink, AttachmentLink } from './CaseLinks'
import { deviationExplanationHref, rbtdExplanationHref } from './lib/explanation-href'
import type { DeviationCaseRow, RbtdCaseRow, NudgeInfo, GuardExperienceInfo } from './lib/types'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { PhoneNumber } from '@/components/PhoneNumber'
import { Phone } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import type { CardCols } from '@/lib/use-card-columns'
import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline-predicate'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { NudgedAgoChip } from './NudgedAgoChip'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** Row-selection wiring passed by CaseExplorer (per tab). When provided, a leading
 *  checkbox column is prepended to both the table and the card view. */
export type TableSelection = {
  selected: Set<string>
  onToggle: (key: string) => void
  /** Keys of the rows on the current page (drives the header select-all). */
  pageKeys: string[]
  onToggleAllPage: (select: boolean) => void
}

/** Build the leading checkbox column. `keyOf` MUST match the table's `rowKey`. */
function selectColumn<T>(keyOf: (r: T) => string, sel: TableSelection): RTColumn<T> {
  const allOnPage = sel.pageKeys.length > 0 && sel.pageKeys.every((k) => sel.selected.has(k))
  const someOnPage = sel.pageKeys.some((k) => sel.selected.has(k))
  return {
    id: 'select', card: 'avatar', thClassName: 'w-8', tdClassName: 'w-8',
    // A real 44x44 <label> box, not a hit slop: this same `render` feeds BOTH the
    // desktop <td> (vertically centred, a slop would be safe) AND the card's
    // `avatar` slot, which MobileCard lays out `items-start` — a centred slop
    // there would poke past the card (tap-target.ts trap 3). A real box is safe
    // in both places, and TAP_ICON_MD still reverts to the w-8 column at md+.
    label: (
      <label htmlFor="case-select-all" className={cn(TAP_ICON_MD, 'flex items-center justify-center cursor-pointer')}>
        {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
        <input
          id="case-select-all"
          type="checkbox"
          aria-label="Select all cases on this page"
          checked={allOnPage}
          ref={(el) => { if (el) el.indeterminate = !allOnPage && someOnPage }}
          onChange={(e) => sel.onToggleAllPage(e.target.checked)}
        />
      </label>
    ),
    render: (r) => {
      const id = `case-select-${keyOf(r)}`
      return (
        <label htmlFor={id} className={cn(TAP_ICON_MD, 'flex items-center justify-center cursor-pointer')} onClick={(e) => e.stopPropagation()}>
          {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
          <input
            id={id}
            type="checkbox"
            aria-label="Select case"
            checked={sel.selected.has(keyOf(r))}
            onChange={() => sel.onToggle(keyOf(r))}
          />
        </label>
      )
    },
  }
}

const deviationKey = (r: DeviationCaseRow) => `${r.kind}-${r.id}`
const rbtdKey = (r: RbtdCaseRow) => r.id

/** Experience cell: '—' when not in the map, "unknown" when the guard has no
 *  usable start date (matches the employees-list convention — do NOT render a
 *  start-unknown guard as "0.0 yrs"), else years to 1dp. */
function experienceCell(guardId: string | null, experienceYears?: Record<string, GuardExperienceInfo>): string {
  const e = guardId ? experienceYears?.[guardId] : undefined
  if (e == null) return '—'
  return e.hasStart ? `${e.years.toFixed(1)} yrs` : 'unknown'
}

export function DeviationTable({ rows, today, view, cardColumns, onOpen, onPickFiler, onPickDetachment, kebabSlot, selection, nudgeMap, experienceYears }: {
  rows: DeviationCaseRow[]
  today: string
  view: 'cards' | 'table'
  cardColumns: CardCols
  onOpen: (row: DeviationCaseRow) => void
  /** Click a filer / detachment name to filter the caseload by it (?sup= / ?det=). */
  onPickFiler: (id: string) => void
  onPickDetachment: (id: string) => void
  /** PR2 injects IasActionsMenu here for IAS rows; PR1 passes nothing. */
  kebabSlot?: (row: DeviationCaseRow) => React.ReactNode
  /** PR2 row-selection; omit to render without checkboxes. */
  selection?: TableSelection
  /** PR3a per-IAS nudge history; chip renders on stalled rows that have an entry. */
  nudgeMap?: Record<string, NudgeInfo>
  /** Guard Experience — guardId -> {years, hasStart}, from v_guard_experience_days. */
  experienceYears?: Record<string, GuardExperienceInfo>
}) {
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')
  if (rows.length === 0) return null

  const statusOf = (r: DeviationCaseRow) =>
    deriveCaseStatus({ hasIas: r.kind === 'ias', voidedAt: r.voidedAt, actionTaken: r.actionTaken, filedAt: r.filedAt, today })

  const columns: RTColumn<DeviationCaseRow>[] = [
    {
      id: 'guard', label: 'Guard', card: 'primary',
      render: (r) => (<>{r.guardName}{r.guardCode ? <span className="text-gray-400"> · {r.guardCode}</span> : ''}</>),
    },
    {
      id: 'experience', label: 'Experience', tdClassName: 'whitespace-nowrap',
      render: (r) => experienceCell(r.guardId, experienceYears),
    },
    { id: 'status', label: 'Status', card: 'secondary', render: (r) => {
      const info = r.iasId ? nudgeMap?.[r.iasId] : undefined
      const stalled = r.iasId ? isStalled(r.filedAt, r.actionTaken, today) : false
      return (
        <span className="inline-flex items-center gap-1.5">
          <StatusPill status={statusOf(r)} />
          {stalled && info && (
            <NudgedAgoChip
              at={info.at}
              title={`Nudged ${info.count}× · last by ${info.by ?? '—'} · ${formatCaseDate(info.at)} ${formatPhtTimeIso(info.at)}`}
            />
          )}
        </span>
      )
    } },
    {
      id: 'contact', label: 'Contact', tableHidden: true,
      render: () => null,
      cardRender: (r) => r.guardContactNumber ? (
        <span className="inline-flex items-center gap-1.5">
          <Phone className="h-3 w-3 flex-shrink-0 text-gray-400" />
          <PhoneNumber value={r.guardContactNumber} compact />
        </span>
      ) : null,
    },
    {
      id: 'detachment', label: 'Detachment',
      render: (r) => r.detachmentId
        ? <FilterLink onPick={() => onPickDetachment(r.detachmentId!)} title="Filter caseload by this detachment">{r.detachmentName}</FilterLink>
        : r.detachmentName,
    },
    { id: 'deviation', label: 'Deviation', render: (r) => r.deviation },
    { id: 'source', label: 'Source', render: (r) => <SourceChip source={r.source} /> },
    {
      id: 'ias', label: 'IAS form', tdClassName: 'whitespace-nowrap',
      render: (r) => r.blotterCaseNo ?? <span className="text-gray-400">— not filed</span>,
    },
    {
      id: 'explanation', label: 'Guard explanation', tdClassName: 'whitespace-nowrap',
      render: (r) => { const href = deviationExplanationHref(r); return href ? <AttachmentLink url={href} /> : <span className="text-gray-400">—</span> },
    },
    {
      id: 'filed', label: 'Filed', tdClassName: 'whitespace-nowrap',
      render: (r) => (r.filedAt ? formatCaseDate(r.filedAt) : '—'),
    },
    {
      id: 'filedBy', label: 'Filed by', tdClassName: 'whitespace-nowrap',
      render: (r) => r.filedById
        ? <FilterLink onPick={() => onPickFiler(r.filedById!)} title="Filter caseload by this filer">{r.filedByName ?? '—'}</FilterLink>
        : <span className="text-gray-400">—</span>,
    },
    ...(kebabSlot
      ? [{
          id: 'actions', label: '', card: 'actions' as const,
          render: (r: DeviationCaseRow) => <span onClick={(e) => e.stopPropagation()}>{kebabSlot(r)}</span>,
        }]
      : []),
  ]

  const allColumns = selection ? [selectColumn(deviationKey, selection), ...columns] : columns

  return (
    <ResponsiveTable
      className="px-4 pb-4"
      columns={allColumns}
      rows={rows}
      rowKey={deviationKey}
      view={view}
      cardColumns={cardColumns}
      rowPadClass={padY}
      rowClassName={(r) => (r.voidedAt ? 'opacity-60' : '')}
      onRowClick={(r) => onOpen(r)}
    />
  )
}

export function RbtdTable({ rows, today: _today, view, cardColumns, onOpen, onPickFiler, onPickDetachment, selection, experienceYears }: {
  rows: RbtdCaseRow[]
  today: string
  view: 'cards' | 'table'
  cardColumns: CardCols
  onOpen: (row: RbtdCaseRow) => void
  /** Click a filer / detachment name to filter the caseload by it (?sup= / ?det=). */
  onPickFiler: (id: string) => void
  onPickDetachment: (id: string) => void
  /** PR2 row-selection; omit to render without checkboxes. */
  selection?: TableSelection
  /** Guard Experience — guardId -> {years, hasStart}, from v_guard_experience_days. */
  experienceYears?: Record<string, GuardExperienceInfo>
}) {
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')
  if (rows.length === 0) return null

  const columns: RTColumn<RbtdCaseRow>[] = [
    {
      id: 'guard', label: 'Guard', card: 'primary',
      render: (r) => (<>{r.guardName}{r.guardCode ? <span className="text-gray-400"> · {r.guardCode}</span> : ''}</>),
    },
    {
      id: 'experience', label: 'Experience', tdClassName: 'whitespace-nowrap',
      render: (r) => experienceCell(r.guardId, experienceYears),
    },
    { id: 'reviewStatus', label: 'Review status', card: 'secondary', render: (r) => <span className="text-xs text-gray-500">{r.reviewStatus}</span> },
    {
      id: 'contact', label: 'Contact', tableHidden: true,
      render: () => null,
      cardRender: (r) => r.guardContactNumber ? (
        <span className="inline-flex items-center gap-1.5">
          <Phone className="h-3 w-3 flex-shrink-0 text-gray-400" />
          <PhoneNumber value={r.guardContactNumber} compact />
        </span>
      ) : null,
    },
    {
      id: 'detachment', label: 'Detachment',
      render: (r) => r.detachmentId
        ? <FilterLink onPick={() => onPickDetachment(r.detachmentId!)} title="Filter caseload by this detachment">{r.detachmentName}</FilterLink>
        : r.detachmentName,
    },
    { id: 'date', label: 'Date', tdClassName: 'whitespace-nowrap', render: (r) => formatCaseDate(r.effectiveDate) },
    { id: 'violations', label: 'Violations', render: (r) => `${r.violationCount ?? 0}/4` },
    { id: 'ias', label: 'IAS form', render: (r) => r.iasBlotter ?? <span className="text-gray-400">—</span> },
    {
      id: 'explanation', label: 'Guard explanation', tdClassName: 'whitespace-nowrap',
      render: (r) => { const href = rbtdExplanationHref(r); return href ? <AttachmentLink url={href} /> : <span className="text-gray-400">—</span> },
    },
    {
      id: 'filedBy', label: 'Filed by', tdClassName: 'whitespace-nowrap',
      render: (r) => r.submittedById
        ? <FilterLink onPick={() => onPickFiler(r.submittedById!)} title="Filter caseload by this filer">{r.submittedByName ?? '—'}</FilterLink>
        : <span className="text-gray-400">—</span>,
    },
  ]

  const allColumns = selection ? [selectColumn(rbtdKey, selection), ...columns] : columns

  return (
    <ResponsiveTable
      className="px-4 pb-4"
      columns={allColumns}
      rows={rows}
      rowKey={rbtdKey}
      view={view}
      cardColumns={cardColumns}
      rowPadClass={padY}
      onRowClick={(r) => onOpen(r)}
    />
  )
}
