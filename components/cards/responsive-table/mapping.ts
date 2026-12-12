import type { ReactNode } from 'react'

export type CardSlot =
  | 'primary'
  | 'secondary'
  | 'avatar'
  | 'actions'
  | 'footer'
  | 'field'
  | 'hidden'
  // ListCard face slots (cardVariant="list"). In the default MobileCard view `name` acts as `primary`,
  // `menu` as `actions` and the rest as `field`, so a column tagged for the list view never vanishes there.
  | 'name'
  | 'code'
  | 'chip'
  | 'fact'
  | 'mainAction'
  | 'menu'

export type RTColumn<TRow> = {
  id: string
  /** <th> content. */
  label: ReactNode
  /** <td> content; also the card value unless `cardRender` is set. */
  render: (row: TRow, index: number) => ReactNode
  align?: 'left' | 'right' | 'center'
  thClassName?: string
  /** Optional hover tooltip on the column header (<th title>). */
  thTitle?: string
  /** `aria-sort` on this column's <th> (a sortable column's current order: ascending / descending / none). */
  thAriaSort?: 'ascending' | 'descending' | 'none'
  /** Static per-column <td> class — carries column-group classes (e.g. DAR `col-payroll`). */
  tdClassName?: string
  /** Card slot. Defaults to 'field'; 'hidden' omits the column from the MobileCard (the list view still puts it in Details). */
  card?: CardSlot
  /** Overrides `render` for the card only, when the card layout diverges from the cell. */
  cardRender?: (row: TRow, index: number) => ReactNode
  /** Field label inside the card grid; defaults to `label` when it is a string, else the column `id`. `''` marks a control column (row checkbox) that the list view leaves out of Details. */
  cardLabel?: string
  /** List card only: leave this column's Details row out when its card value is empty, instead of showing a label with "—". */
  hideWhenEmpty?: boolean
  /** Card-only pseudo-column (no <th>/<td>). */
  tableHidden?: boolean
  /**
   * Pin this column to the right edge of the table's scroller (sticky, so it stays in reach when the table scrolls sideways; no effect
   * on the cards). The value is the column's fixed width as a CSS length (e.g. '7rem'): a pinned column is that wide and no other, which
   * is what lets the pinned column before it know its right offset. Pinned columns must be the LAST columns, side by side.
   */
  pinEnd?: string
}

/** Right offset of every pinned column: the summed widths of the pinned columns after it ('0' for the last one). */
export function pinEndOffsets<TRow>(columns: RTColumn<TRow>[]): Map<string, string> {
  const out = new Map<string, string>()
  const after: string[] = []
  for (let i = columns.length - 1; i >= 0; i--) {
    const w = columns[i].pinEnd
    if (!w) continue
    out.set(columns[i].id, after.length === 0 ? '0' : after.length === 1 ? after[0] : `calc(${after.join(' + ')})`)
    after.push(w)
  }
  return out
}

/** Columns rendered as table cells (everything except card-only pseudo-columns). */
export function tableColumns<TRow>(columns: RTColumn<TRow>[]): RTColumn<TRow>[] {
  return columns.filter((c) => !c.tableHidden)
}

export type CardSlots<TRow> = {
  avatar?: RTColumn<TRow>
  primary?: RTColumn<TRow>
  secondary?: RTColumn<TRow>
  actions?: RTColumn<TRow>
  footer?: RTColumn<TRow>
  fields: RTColumn<TRow>[]
}

/** Group columns by MobileCard slot. `card` defaults to 'field'; 'hidden' is dropped. */
export function splitColumnsForCard<TRow>(columns: RTColumn<TRow>[]): CardSlots<TRow> {
  const slots: CardSlots<TRow> = { fields: [] }
  for (const col of columns) {
    switch (col.card ?? 'field') {
      case 'hidden': break
      case 'avatar': slots.avatar = col; break
      case 'primary':
      case 'name': slots.primary = col; break
      case 'secondary': slots.secondary = col; break
      case 'actions':
      case 'menu': slots.actions = col; break
      case 'footer': slots.footer = col; break
      case 'field':
      case 'code':
      case 'chip':
      case 'fact':
      case 'mainAction': slots.fields.push(col); break
    }
  }
  return slots
}

/** The card value for a column (cardRender overrides render). */
export function cardValue<TRow>(col: RTColumn<TRow>, row: TRow, index: number): ReactNode {
  return (col.cardRender ?? col.render)(row, index)
}

export type CardFieldEntry = { id: string; label: string; node: ReactNode }

/** Non-empty card field entries for a row (omits null/undefined/false values). */
export function cardFieldsForRow<TRow>(
  fields: RTColumn<TRow>[],
  row: TRow,
  index: number,
): CardFieldEntry[] {
  const out: CardFieldEntry[] = []
  for (const col of fields) {
    const node = cardValue(col, row, index)
    if (node === null || node === undefined || node === false) continue
    const label = col.cardLabel ?? (typeof col.label === 'string' ? col.label : col.id)
    out.push({ id: col.id, label, node })
  }
  return out
}

export type ListCardSlots<TRow> = {
  name?: RTColumn<TRow>
  code?: RTColumn<TRow>
  /** At most two; a third spills into `details`. */
  chips: RTColumn<TRow>[]
  fact?: RTColumn<TRow>
  mainAction?: RTColumn<TRow>
  menu?: RTColumn<TRow>
  /** Every other table column, in column order. */
  details: RTColumn<TRow>[]
}

/**
 * A control column (a row checkbox, a select-all) is not a Details entry: `cardLabel: ''` says so explicitly, and a blank
 * string `label` does too. Any other column stays, a JSX header (a sort button) included: its label falls back to the column id.
 */
function hasDetailLabel<TRow>(col: RTColumn<TRow>): boolean {
  if (col.cardLabel !== undefined) return col.cardLabel !== ''
  return typeof col.label !== 'string' || col.label.trim() !== ''
}

/** The label of a Details entry (cardLabel, else a string label). */
export function detailLabel<TRow>(col: RTColumn<TRow>): string {
  return col.cardLabel ?? (typeof col.label === 'string' ? col.label : col.id)
}

/**
 * Group columns for ListCard. The first column per face slot wins the face (`actions` is the `menu`; the first two
 * `chip` columns are the chips); every other table column, including a `hidden` one and any spilled extra, goes to
 * `details` in column order, so nothing visible in the table is lost on a phone. A card-only (`tableHidden`)
 * column counts only on a face slot. A control column (`cardLabel: ''`, or a blank string `label`) is left out of Details;
 * a column with a JSX header and no `cardLabel` stays, labelled by its id.
 */
export function splitColumnsForListCard<TRow>(columns: RTColumn<TRow>[]): ListCardSlots<TRow> {
  const slots: ListCardSlots<TRow> = { chips: [], details: [] }
  const spill = (col: RTColumn<TRow>) => {
    if (hasDetailLabel(col)) slots.details.push(col)
  }
  for (const col of columns) {
    const slot = col.card ?? 'field'
    switch (slot) {
      case 'name':
        if (slots.name) spill(col); else slots.name = col
        break
      case 'code':
        if (slots.code) spill(col); else slots.code = col
        break
      case 'fact':
        if (slots.fact) spill(col); else slots.fact = col
        break
      case 'mainAction':
        if (slots.mainAction) spill(col); else slots.mainAction = col
        break
      case 'menu':
      case 'actions':
        if (slots.menu) spill(col); else slots.menu = col
        break
      case 'chip':
        if (slots.chips.length < 2) slots.chips.push(col); else spill(col)
        break
      default:
        if (!col.tableHidden) spill(col)
    }
  }
  return slots
}
