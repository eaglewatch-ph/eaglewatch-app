// app/dashboard/admin/deployment/demand/DemandCards.tsx
'use client'

// The Demand Chart on a phone (below `md`): one Panel per region of ListCards, one card per detachment row, instead of the grid that
// has to be scrolled sideways. DemandTable owns every piece of state (sort, collapsed regions, hidden rows, expanded stores) and the
// column definitions (GROUPS); this file only draws them, so the grid and the cards can never disagree and a column added to GROUPS
// shows up in Details with no change here. Details = every number the grid shows for the row, labelled like the grid.
import { useId, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { ChevronDown, MoreHorizontal } from 'lucide-react'
import MobileSort, { type MobileSortOption } from '@/components/tables/MobileSortSelect'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ListCard, type ListCardDetail } from '@/components/ui/list-card'
import { Panel } from '@/components/ui/panel'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { mddbdoVerdictClass, rowRatioLabel } from '@/lib/demand/row-mddbdo'
import { formatPoolSplit } from '@/lib/demand/pool-split'
import type { ClusterRow, SectionTotal } from '@/lib/demand/types'
import type { Group, GroupedRow, SortState } from './DemandTable'

// ---------- Which layout to mount ----------
// Below `md` the cards; from `md` the grid. Only one of them is mounted once the page is hydrated (hundreds of rows twice is a
// heavy DOM); before that (the server render) both are, each hidden by CSS at the other width, so a phone paints cards and a desktop
// paints the grid with no flash. Without `matchMedia` (a test, an old browser) it is the grid, the layout this page always had.
const MD_QUERY = '(min-width: 48rem)'
function subscribeLayout(onChange: () => void): () => void {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {}
  const mq = window.matchMedia(MD_QUERY)
  mq.addEventListener('change', onChange)
  return () => mq.removeEventListener('change', onChange)
}
function layoutNow(): 'cards' | 'grid' {
  if (typeof window === 'undefined' || !window.matchMedia) return 'grid'
  return window.matchMedia(MD_QUERY).matches ? 'grid' : 'cards'
}
export function useDemandLayout(): 'both' | 'cards' | 'grid' {
  return useSyncExternalStore<'both' | 'cards' | 'grid'>(subscribeLayout, layoutNow, () => 'both')
}

// ---------- Card front ----------
function regularRequired(r: Pick<ClusterRow, 'regular_ds_count' | 'regular_ns_count'>): number {
  return (r.regular_ds_count ?? 0) + (r.regular_ns_count ?? 0)
}

function verdictTone(row: ClusterRow): StatusTone | null {
  const cls = mddbdoVerdictClass(row)
  if (cls.includes('emerald')) return 'success'
  if (cls.includes('amber')) return 'warning'
  if (cls.includes('red')) return 'danger'
  return null
}

function chipsFor(row: ClusterRow): [] | [React.ReactNode] | [React.ReactNode, React.ReactNode] {
  const chips: React.ReactNode[] = []
  const v = row.lacking_or_dayoff
  if (v !== null && v !== undefined && v < 0) chips.push(<StatusChip key="lack" tone="danger">Lacking {-v}</StatusChip>)
  else if (v !== null && v !== undefined && v > 0) chips.push(<StatusChip key="lack" tone="success">Day-off cushion +{v}</StatusChip>)
  const tone = verdictTone(row)
  if (tone && row.theoretical_mddbdo !== null && row.theoretical_mddbdo !== undefined) {
    chips.push(<StatusChip key="mddbdo" tone={tone}>MDDBDO {Number.isInteger(row.theoretical_mddbdo) ? row.theoretical_mddbdo : row.theoretical_mddbdo.toFixed(1)}</StatusChip>)
  }
  return chips as [] | [React.ReactNode] | [React.ReactNode, React.ReactNode]
}

function factFor(row: ClusterRow): React.ReactNode {
  return (
    <>
      On duty {row.on_duty_count ?? '—'} of {regularRequired(row)} required
      {row.incoming_count > 0 && ` (+${row.incoming_count} incoming)`}
    </>
  )
}

// ---------- Details: every grid number, from GROUPS ----------
/** Detail rows for one row: the locked columns, then each group's cells (a non-collapsible group's one cell; else its expanded cells). */
export function detailsFor(row: ClusterRow, groups: Group[], city?: string): ListCardDetail[] {
  const d: ListCardDetail[] = []
  if (city !== undefined) d.push({ id: 'city', label: 'City', value: city })
  d.push({ id: 'ratio', label: 'Work-Rest Ratio', value: rowRatioLabel(row) })
  d.push({
    id: 'onduty',
    label: 'On Duty Guards',
    value: <>{row.on_duty_count ?? '—'}{row.incoming_count > 0 && ` (+${row.incoming_count} incoming)`}</>,
  })
  for (const g of groups) {
    const cells = g.nonCollapsible ? [g.collapsed] : g.expanded
    cells.forEach((c, i) => {
      d.push({
        id: `${g.key}-${i}`,
        label: g.nonCollapsible ? g.title : `${g.title} · ${c.label}`,
        value: <span className={c.cellClass?.(row)}>{c.cardRender ? c.cardRender(row) : c.render(row)}</span>,
      })
    })
  }
  if (row.pool_split) d.push({ id: 'split', label: 'Per-site split (DS/NS)', value: formatPoolSplit(row.pool_split) })
  return d
}

/** The phone's Sort list: the grid's sortable columns, with the labels Details uses. */
export function sortOptionsFor(groups: Group[]): MobileSortOption[] {
  const out: MobileSortOption[] = [{ key: 'on_duty_count', label: 'On Duty Guards', kind: 'number' }]
  for (const g of groups) {
    const cells = g.nonCollapsible ? [g.collapsed] : g.expanded
    for (const c of cells) {
      if (!c.sortKey || out.some((o) => o.key === c.sortKey)) continue
      out.push({ key: c.sortKey, label: g.nonCollapsible ? g.title : `${g.title} · ${c.label}`, kind: 'number' })
    }
  }
  return out
}

function RowActions({ label, onHide }: { label: string; onHide: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" className={TAP_ICON_ALWAYS} aria-label={`Actions for ${label}`}>
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem onSelect={onHide}>Hide this row</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function NameLink({ row }: { row: ClusterRow }) {
  return row.cluster.detachmentIds.length > 0 ? (
    <Link
      href={`/dashboard/supervisors-portal/roster?dets=${row.cluster.detachmentIds.join(',')}`}
      className={`${TAP_ALWAYS} inline-flex items-center text-foreground no-underline hover:text-link hover:underline`}
    >
      {row.cluster.label}
    </Link>
  ) : (
    <span>{row.cluster.label}</span>
  )
}

// ---------- Totals ----------
function TotalsLine({ label, total }: { label: string; total: SectionTotal }) {
  const v = total.lacking_or_dayoff
  return (
    <p className="min-w-0 break-words text-sm font-medium">
      {label}: on duty {total.on_duty_count} of {regularRequired(total)} required
      {total.incoming_count > 0 && ` (+${total.incoming_count} incoming)`}
      {v < 0 && <> · Lacking {-v}</>}
      {v > 0 && <> · Day-off cushion +{v}</>}
    </p>
  )
}

/** Detail rows for a totals line: each group's total, labelled like the row's Details; the grand total adds the Expired 201 Files breakdown. */
export function totalsDetailsFor(total: SectionTotal, groups: Group[], withBreakdown = false): ListCardDetail[] {
  const d: ListCardDetail[] = []
  for (const g of groups) {
    const cells = g.nonCollapsible ? [g.collapsed] : g.expanded
    cells.forEach((c, i) => {
      d.push({ id: `${g.key}-${i}`, label: g.nonCollapsible ? g.title : `${g.title} · ${c.label}`, value: c.renderTotal(total) })
      if (withBreakdown && c.headerTooltip) {
        d.push({ id: `${g.key}-${i}-breakdown`, label: `${c.label} by document`, value: <span className="whitespace-pre-line">{c.headerTooltip(total)}</span> })
      }
    })
  }
  return d
}

/** The totals line's Details: the same disclosure look as a ListCard's, without the card around it. */
function TotalsDetails({ label, details }: { label: string; details: ListCardDetail[] }) {
  const panelId = useId()
  const [open, setOpen] = useState(false)
  return (
    <div className="space-y-2">
      <Button type="button" variant="ghost" className={cn(TAP_ALWAYS, 'shrink-0')} aria-label={`Details of ${label}`} aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)}>
        Details
        <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </Button>
      <dl id={panelId} hidden={!open} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t pt-2">
        {details.map((d) => (
          <div key={d.id} className="contents">
            <dt className="text-xs text-muted-foreground">{d.label}</dt>
            <dd className="min-w-0 break-words text-sm">{d.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

export type CardRegion = {
  /** The saved-state key ("NCR", "LUZON", …), never shown. */
  title: string
  label: string
  grouped: GroupedRow[]
  total: SectionTotal
}

export default function DemandCards({
  regions, grandTotal, groups, sort, setSort, collapsedSections, onToggleSection, expandedClusters, onToggleCluster, hiddenRows, onHideRow, onShowRegionRows,
}: {
  regions: CardRegion[]
  grandTotal: SectionTotal
  groups: Group[]
  sort: SortState
  setSort: (s: SortState) => void
  collapsedSections: Set<string>
  onToggleSection: (title: string) => void
  expandedClusters: Set<string>
  onToggleCluster: (key: string) => void
  hiddenRows: Set<string>
  onHideRow: (key: string) => void
  onShowRegionRows: (keys: string[]) => void
}) {
  return (
    <div className="space-y-4">
      <div className="[&_select]:min-h-[44px]">
        <MobileSort
          options={sortOptionsFor(groups)}
          state={sort}
          setSort={(s) => setSort(s as SortState)}
        />
      </div>
      {regions.map((reg) => {
        const collapsed = collapsedSections.has(reg.title)
        const hiddenInRegion = reg.grouped.map((g) => g.row.cluster.key).filter((k) => hiddenRows.has(k))
        const shown = reg.grouped.filter((g) => !hiddenRows.has(g.row.cluster.key))
        return (
          <Panel
            key={reg.title}
            title={<>{reg.label} <span className="font-medium text-muted-foreground">({reg.grouped.length})</span></>}
            actions={
              <>
                {!collapsed && hiddenInRegion.length > 0 && (
                  <Button type="button" variant="outline" className={TAP_ALWAYS} onClick={() => onShowRegionRows(hiddenInRegion)}>
                    Show {hiddenInRegion.length} hidden
                  </Button>
                )}
                <Button type="button" variant="outline" className={TAP_ALWAYS} aria-expanded={!collapsed} onClick={() => onToggleSection(reg.title)}>
                  {collapsed ? 'Expand' : 'Collapse'}<span className="sr-only"> {reg.label}</span>
                </Button>
              </>
            }
          >
            <div className="space-y-3">
              <TotalsLine label={`${reg.label} subtotal`} total={reg.total} />
              <TotalsDetails label={`${reg.label} subtotal`} details={totalsDetailsFor(reg.total, groups)} />
              {!collapsed && shown.length === 0 && <p className="text-sm text-muted-foreground">No rows to show.</p>}
              {!collapsed && shown.map((g) => {
                const row = g.row
                const members = row.memberRows ?? []
                const open = members.length > 0 && expandedClusters.has(row.cluster.key)
                return (
                  <div key={row.cluster.key} className="space-y-2">
                    <ListCard
                      name={<NameLink row={row} />}
                      chips={chipsFor(row)}
                      fact={factFor(row)}
                      mainAction={members.length > 0 ? (
                        <Button type="button" variant="outline" className={TAP_ALWAYS} aria-expanded={open} onClick={() => onToggleCluster(row.cluster.key)}>
                          {open ? 'Hide' : 'Show'} {members.length} stores<span className="sr-only"> of {row.cluster.label}</span>
                        </Button>
                      ) : undefined}
                      menu={<RowActions label={row.cluster.label} onHide={() => onHideRow(row.cluster.key)} />}
                      details={detailsFor(row, groups, g.cityLabel)}
                    />
                    {open && (
                      <div className="ml-4 space-y-2">
                        <h3 className="text-sm font-semibold">Stores</h3>
                        {members.map((m, mi) => (
                          <ListCard
                            key={`${row.cluster.key}::m${mi}`}
                            name={<NameLink row={m} />}
                            chips={chipsFor(m)}
                            fact={factFor(m)}
                            details={detailsFor(m, groups)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </Panel>
        )
      })}
      <div className="rounded-lg border bg-card p-4">
        <TotalsLine label="Grand total" total={grandTotal} />
        <TotalsDetails label="Grand total" details={totalsDetailsFor(grandTotal, groups, true)} />
      </div>
    </div>
  )
}
