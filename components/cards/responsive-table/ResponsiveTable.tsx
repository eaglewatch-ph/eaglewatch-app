'use client'

import { Fragment, isValidElement, useLayoutEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react'
import MobileCard from '@/components/cards/MobileCard'
import { CardField, CardFields } from '@/components/cards/CardFields'
import { EmptyState } from '@/components/ui/empty-state'
import { ListCard, isEmptyDetail } from '@/components/ui/list-card'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { CARD_GRID_CLASS, type CardCols } from '@/lib/use-card-columns'
import { TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  type RTColumn,
  splitColumnsForCard,
  tableColumns,
  cardValue,
  cardFieldsForRow,
  splitColumnsForListCard,
  detailLabel,
  pinEndOffsets,
} from './mapping'

type TableView = 'cards' | 'table'

export type ResponsiveTableProps<TRow> = {
  columns: RTColumn<TRow>[]
  rows: TRow[]
  rowKey: (row: TRow) => string
  /** Controlled: omit → pure-CSS responsive (cards <md, table md+); set → only that mode. */
  view?: TableView
  /** Inline min-width on <table> for horizontal scroll within ScrollHintRow. */
  tableMinWidth?: string
  /** Sticky thead inside the scroll container (default true). */
  stickyHeader?: boolean
  /** Density-aware vertical padding (e.g. densityPadY(...)); default 'py-2'. */
  rowPadClass?: string
  /** Per-row class on <tr> AND the card wrapper. */
  rowClassName?: (row: TRow) => string
  emptyState?: ReactNode
  /** Desktop card-grid column count (1/2/3). Phones are always a single column
   *  (the grid base is `grid-cols-1`). Omit → single-column stack. */
  cardColumns?: CardCols
  /** Chrome above the card list (e.g. DAR select-all). */
  cardsHeader?: ReactNode
  /** Phone/card rendering. 'mobile' (default) = MobileCard. 'list' = the EWDS ListCard: the first column tagged name / code / fact /
   *  mainAction / menu (or actions) and the first two tagged chip form its face. Every other table column, and any column that loses
   *  a face slot, goes to its Details, except a column with `cardLabel: ''` or with no `cardLabel` and a blank string `label` (left
   *  out). A card-only (`tableHidden`) column shows only when tagged with a face slot. */
  cardVariant?: 'mobile' | 'list'
  /** Desktop table only: content for a full-width row right under a data row (null / undefined = none). The page decides which rows are open;
   *  phones show the same facts in the card's Details instead. */
  expandedRow?: (row: TRow) => ReactNode
  /** 'list' cards only: the page owns each card's Details (open now? / toggled), e.g. so a shared link opens one. Omit → each card keeps its own state. */
  cardDetails?: { open: (row: TRow) => boolean; onToggle: (row: TRow) => void }
  /** Wires both <tr onClick> and MobileCard onClick (not wired in 'list' cards: put navigation on the name link). */
  onRowClick?: (row: TRow) => void
  /** id of a visible heading that names the desktop <table> (aria-labelledby). */
  ariaLabelledBy?: string
  className?: string
  /** The page these rows belong to; when it changes, the list goes back to its start. */
  page?: number
  /** The page changed for a reason other than this list's own pager: the list's box still goes back to its start, but the window does not move. */
  holdScreen?: boolean
}

// An EmptyState brings its own vertical padding (py-12): the box around it must not add a second one (#3059). Any other empty state keeps the box padding.
function emptyBoxPad(emptyState: ReactNode): string {
  return isValidElement(emptyState) && emptyState.type === EmptyState ? '' : 'py-12'
}

const ALIGN: Record<'left' | 'right' | 'center', string> = {
  left: 'text-left',
  right: 'text-right',
  center: 'text-center',
}

// A pinned column (pinEnd): sticky to the right edge like the other sticky table cells (IdofLedgerTable's `sticky right-0 z-10` + left shadow).
// Every cell takes the column's fixed width (width = min = max), so the column before it can sit exactly that far from the edge (its `right`
// is the summed widths of the pinned columns after it, from pinEndOffsets). The header cell is z-10 inside the sticky thead (itself z-10, above
// the body); a body cell is z-[1], and `bg-inherit` takes the row's own opaque background (the row is bg-white when a column is pinned), hover included.
// Only the first pinned column casts the left shadow, so scrolled content visibly passes under the group. No pinEnd → no change at all.
// Written out in full (Tailwind cannot see a built-up class). The header's version keeps the thead's bottom hairline and wins over its `[&_th]:shadow` rule with `!`.
const PIN_SHADOW_TD = 'shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]'
const PIN_SHADOW_TH = '!shadow-[inset_0_-1px_0_#e5e7eb,-6px_0_6px_-6px_rgba(0,0,0,0.12)]'
// ewds-ok: the pinned header cell must paint exactly the thead's own bg-zinc-50 (below), or it shows as a different patch
const PIN_TH_BG = 'bg-zinc-50'
function pinStyle(width: string, offset: string): CSSProperties {
  return { right: offset, width, minWidth: width, maxWidth: width }
}

function DataTable<TRow>(props: ResponsiveTableProps<TRow> & { scrollerRef?: RefObject<HTMLDivElement | null> }) {
  const {
    columns, rows, rowKey, tableMinWidth, stickyHeader = true,
    rowPadClass = 'py-2', rowClassName, emptyState, onRowClick, ariaLabelledBy, expandedRow, scrollerRef,
  } = props
  const cols = tableColumns(columns)
  const pinOffsets = pinEndOffsets(cols)
  const firstPinnedId = cols.find((c) => c.pinEnd)?.id
  return (
    <ScrollHintRow scrollRef={scrollerRef} className="overflow-y-auto overscroll-contain rounded-lg border border-zinc-200 bg-white max-h-[75dvh]">
      <table aria-labelledby={ariaLabelledBy} className="w-full text-sm" style={tableMinWidth ? { minWidth: tableMinWidth } : undefined}>
        <thead
          className={cn(
            'bg-zinc-50 text-left text-xs uppercase tracking-wide text-zinc-600',
            stickyHeader && 'sticky top-0 z-10 [&_th]:bg-zinc-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]',
          )}
        >
          <tr>
            {cols.map((c) => (
              <th
                key={c.id}
                title={c.thTitle}
                aria-sort={c.thAriaSort}
                className={cn('px-3', rowPadClass, c.align && ALIGN[c.align], c.pinEnd && `sticky z-10 ${PIN_TH_BG}`, c.id === firstPinnedId && PIN_SHADOW_TH, c.thClassName)}
                style={c.pinEnd ? pinStyle(c.pinEnd, pinOffsets.get(c.id)!) : undefined}
              >
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={cols.length} className={cn('px-3 text-center text-sm text-zinc-500', emptyBoxPad(emptyState))}>
                {emptyState ?? 'No rows match the current filters.'}
              </td>
            </tr>
          ) : (
            rows.map((row, i) => {
              const extra = expandedRow?.(row)
              return (
              <Fragment key={rowKey(row)}>
              <tr
                // TAP_ROW_MD only when the row is clickable. This table looks
                // desktop-only — the uncontrolled mode wraps it `hidden
                // md:block` — but a `view` prop overrides that wrapper, and
                // `useTableView` starts EVERY render in 'table', so a phone
                // renders these rows until the mount effect runs and keeps
                // rendering them if that is the saved preference. At the
                // default `py-2` a one-line row is 36px there.
                className={cn(
                  'border-t border-zinc-200',
                  pinOffsets.size > 0 && 'bg-white',
                  onRowClick && `cursor-pointer hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${TAP_ROW_MD}`,
                  rowClassName?.(row),
                )}
                tabIndex={onRowClick ? 0 : undefined}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                onKeyDown={onRowClick ? (e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  // Cell renderers may embed their own interactive controls
                  // (checkboxes, links, kebab menus) that stopPropagation on
                  // click — mirror that guard for keydown so Enter/Space on a
                  // nested control doesn't also fire the row's onRowClick.
                  if ((e.target as HTMLElement).closest('button,a,input,textarea,select,[role="button"]')) return
                  e.preventDefault()
                  onRowClick(row)
                } : undefined}
              >
                {cols.map((c) => (
                  <td
                    key={c.id}
                    className={cn('px-3', rowPadClass, c.align && ALIGN[c.align], c.pinEnd && 'sticky z-[1] bg-inherit', c.id === firstPinnedId && PIN_SHADOW_TD, c.tdClassName)}
                    style={c.pinEnd ? pinStyle(c.pinEnd, pinOffsets.get(c.id)!) : undefined}
                  >
                    {c.render(row, i)}
                  </td>
                ))}
              </tr>
              {extra != null && extra !== false && (
                <tr className="border-t bg-muted/40">
                  <td colSpan={cols.length} className="px-3 py-2">{extra}</td>
                </tr>
              )}
              </Fragment>
              )
            })
          )}
        </tbody>
      </table>
    </ScrollHintRow>
  )
}

function CardList<TRow>(props: ResponsiveTableProps<TRow>) {
  const { columns, rows, rowKey, emptyState, cardColumns, cardsHeader, onRowClick, rowClassName, cardVariant, cardDetails } = props
  const isList = cardVariant === 'list'
  const slots = splitColumnsForCard(columns)
  const listSlots = isList ? splitColumnsForListCard(columns) : null
  // Multi-column desktop grid when cardColumns is set; phones stay single-column
  // (grid base is grid-cols-1). Otherwise a plain vertical stack.
  const listCls = cardColumns
    ? `grid grid-cols-1 ${CARD_GRID_CLASS[cardColumns]} items-start gap-2`
    : 'space-y-2'
  return (
    <div className="space-y-2">
      {cardsHeader}
      {rows.length === 0 ? (
        <div className={cn('rounded-lg border border-zinc-200 bg-white px-4 text-center text-sm text-zinc-500', emptyBoxPad(emptyState))}>
          {emptyState ?? 'No rows match the current filters.'}
        </div>
      ) : (
        <div className={listCls}>
          {rows.map((row, i) => {
          // Only the active variant's renderers run: the MobileCard fields are not evaluated in list mode.
          const fields = listSlots ? [] : cardFieldsForRow(slots.fields, row, i)
          const cls = rowClassName?.(row)
          const card = listSlots ? (
            <ListCard
              className={cls || undefined}
              detailsOpen={cardDetails ? cardDetails.open(row) : undefined}
              onDetailsToggle={cardDetails ? () => cardDetails.onToggle(row) : undefined}
              name={listSlots.name ? cardValue(listSlots.name, row, i) : undefined}
              code={listSlots.code ? cardValue(listSlots.code, row, i) : undefined}
              chips={listSlots.chips.map((c) => cardValue(c, row, i)).filter((v) => !isEmptyDetail(v)) as [ReactNode, ReactNode]}
              fact={listSlots.fact ? cardValue(listSlots.fact, row, i) : undefined}
              mainAction={listSlots.mainAction ? cardValue(listSlots.mainAction, row, i) : undefined}
              menu={listSlots.menu ? cardValue(listSlots.menu, row, i) : undefined}
              details={listSlots.details.flatMap((c) => {
                const v = cardValue(c, row, i)
                if (c.hideWhenEmpty && isEmptyDetail(v)) return []
                return [{ id: c.id, label: detailLabel(c), value: isEmptyDetail(v) ? null : v }]
              })}
            />
          ) : (
            <MobileCard
              rowId={rowKey(row)}
              avatar={slots.avatar ? cardValue(slots.avatar, row, i) : undefined}
              primary={slots.primary ? cardValue(slots.primary, row, i) : undefined}
              secondary={slots.secondary ? cardValue(slots.secondary, row, i) : undefined}
              actions={slots.actions ? cardValue(slots.actions, row, i) : undefined}
              footer={slots.footer ? cardValue(slots.footer, row, i) : undefined}
              body={
                fields.length > 0 ? (
                  <CardFields className="text-xs">
                    {fields.map((f) => (
                      <CardField key={f.id} label={f.label}>
                        {f.node}
                      </CardField>
                    ))}
                  </CardFields>
                ) : undefined
              }
              onClick={onRowClick ? () => onRowClick(row) : undefined}
            />
          )
          return (
            // In list mode the class goes on the card itself (its own bg-card would hide it on the wrapper).
            <div key={rowKey(row)} className={listSlots ? undefined : cls || undefined}>
              {card}
            </div>
          )
          })}
        </div>
      )}
    </div>
  )
}

export default function ResponsiveTable<TRow>(props: ResponsiveTableProps<TRow>) {
  const { view, className, page, holdScreen } = props
  const wrapRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const shownPage = useRef(page)
  useLayoutEffect(() => {
    if (shownPage.current === page) return
    shownPage.current = page
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0
    const el = wrapRef.current
    if (!el || holdScreen) return
    const margin = parseFloat(getComputedStyle(el).scrollMarginTop) || 0
    // A top that is already on screen stays put.
    if (el.getBoundingClientRect().top < margin) el.scrollIntoView?.({ block: 'start' })
  }, [page, holdScreen])
  const wrapClass = page === undefined ? className : cn('scroll-mt-20', className)
  const table = <DataTable {...props} scrollerRef={scrollerRef} />
  return (
    <div ref={wrapRef} className={wrapClass}>
      {view === 'table' ? table : view === 'cards' ? <CardList {...props} /> : (
        <>
          <div className="md:hidden"><CardList {...props} /></div>
          <div className="hidden md:block">{table}</div>
        </>
      )}
    </div>
  )
}

export type { RTColumn } from './mapping'
