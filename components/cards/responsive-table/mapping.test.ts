import { createElement } from 'react'
import { describe, it, expect } from 'vitest'
import {
  tableColumns,
  splitColumnsForCard,
  splitColumnsForListCard,
  detailLabel,
  cardValue,
  cardFieldsForRow,
  type RTColumn,
} from './mapping'

type Row = { a: string; b: string; c: string | null }

const cols: RTColumn<Row>[] = [
  { id: 'a', label: 'A', render: (r) => r.a, card: 'primary' },
  { id: 'b', label: 'B', render: (r) => r.b, card: 'secondary' },
  // default slot is 'field'; cardRender returns null when c is null → omitted from card
  { id: 'c', label: 'C', render: (r) => r.c ?? '—', cardRender: (r) => r.c },
  { id: 'd', label: 'D', render: (r) => r.a, card: 'hidden' },
  { id: 'e', label: 'E', render: () => 'pseudo', tableHidden: true, cardLabel: 'EE' },
]

describe('tableColumns', () => {
  it('excludes tableHidden pseudo-columns', () => {
    expect(tableColumns(cols).map((c) => c.id)).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('splitColumnsForCard', () => {
  it('routes columns to slots; default is field; hidden dropped', () => {
    const s = splitColumnsForCard(cols)
    expect(s.primary?.id).toBe('a')
    expect(s.secondary?.id).toBe('b')
    expect(s.fields.map((c) => c.id)).toEqual(['c', 'e'])
    expect(s.avatar).toBeUndefined()
  })
})

describe('cardValue', () => {
  it('prefers cardRender over render', () => {
    const col: RTColumn<Row> = { id: 'x', label: 'X', render: () => 'table', cardRender: () => 'card' }
    expect(cardValue(col, { a: '', b: '', c: null }, 0)).toBe('card')
  })
  it('falls back to render when no cardRender', () => {
    expect(cardValue(cols[0], { a: 'AV', b: '', c: null }, 0)).toBe('AV')
  })
})

describe('cardFieldsForRow', () => {
  it('keeps non-null fields and labels via cardLabel ?? label', () => {
    const s = splitColumnsForCard(cols)
    const present = cardFieldsForRow(s.fields, { a: 'x', b: 'y', c: 'has' }, 0)
    expect(present.map((f) => [f.id, f.label, f.node])).toEqual([
      ['c', 'C', 'has'],
      ['e', 'EE', 'pseudo'],
    ])
  })
  it('omits fields whose value is null/undefined', () => {
    const s = splitColumnsForCard(cols)
    const omitted = cardFieldsForRow(s.fields, { a: 'x', b: 'y', c: null }, 0)
    expect(omitted.map((f) => f.id)).toEqual(['e'])
  })
  it('omits false but keeps 0 and empty-string and "—" nodes', () => {
    type N = { id: string }
    const fields: RTColumn<N>[] = [
      { id: 'falsy', label: 'Falsy', render: () => false },
      { id: 'undef', label: 'Undef', render: () => undefined },
      { id: 'zero', label: 'Zero', render: () => 0 },
      { id: 'empty', label: 'Empty', render: () => '' },
      { id: 'dash', label: 'Dash', render: () => '—' },
    ]
    const out = cardFieldsForRow(fields, { id: 'x' }, 0)
    expect(out.map((f) => f.id)).toEqual(['zero', 'empty', 'dash'])
    expect(out.map((f) => f.node)).toEqual([0, '', '—'])
  })
})

describe('splitColumnsForListCard', () => {
  type R = { v: string }
  const listCols: RTColumn<R>[] = [
    { id: 'pick', label: createElement('input', { type: 'checkbox' }), cardLabel: '', render: () => 'cb' },
    { id: 'blank', label: '', render: () => 'cb' },
    { id: 'sort', label: createElement('button', null, 'Joined'), render: (r) => r.v },
    { id: 'name', label: 'Name', render: (r) => r.v, card: 'name' },
    { id: 'code', label: 'Code', render: (r) => r.v, card: 'code' },
    { id: 'c1', label: 'Status', render: (r) => r.v, card: 'chip' },
    { id: 'c2', label: 'Shift', render: (r) => r.v, card: 'chip' },
    { id: 'c3', label: 'Type', render: (r) => r.v, card: 'chip' },
    { id: 'f1', label: 'Detachment', render: (r) => r.v, card: 'fact' },
    { id: 'f2', label: 'Region', render: (r) => r.v, card: 'fact' },
    { id: 'act', label: '', render: () => 'menu', card: 'actions' },
    { id: 'hid', label: 'Internal', render: (r) => r.v, card: 'hidden' },
    { id: 'plain', label: 'Phone', render: (r) => r.v },
    { id: 'pseudo', label: 'Pseudo', render: (r) => r.v, tableHidden: true },
  ]

  // A column visible in the table must never vanish on a phone: it is on the face or in Details.
  it('list mode keeps every table column: face or Details', () => {
    const s = splitColumnsForListCard(listCols)
    expect(s.name?.id).toBe('name')
    expect(s.code?.id).toBe('code')
    expect(s.chips.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(s.fact?.id).toBe('f1')
    expect(s.menu?.id).toBe('act')
    expect(s.details.map((c) => c.id)).toEqual(['sort', 'c3', 'f2', 'hid', 'plain'])
    // a JSX-header column (a sort button) stays, labelled by its id; the control columns (cardLabel '' or a blank label) and the card-only pseudo-column do not
    expect(s.details.map((c) => c.id)).not.toContain('pick')
    expect(s.details.map((c) => c.id)).not.toContain('blank')
    expect(detailLabel(s.details[0])).toBe('sort')
    expect(s.details.map((c) => c.id)).not.toContain('pseudo')
  })

  // A column tagged for the list view must still show if the same page renders MobileCard.
  it('mobile mode keeps new-slot columns', () => {
    const s = splitColumnsForCard(listCols)
    expect(s.primary?.id).toBe('name')
    expect(s.actions?.id).toBe('act')
    expect(s.fields.map((c) => c.id)).toEqual(['pick', 'blank', 'sort', 'code', 'c1', 'c2', 'c3', 'f1', 'f2', 'plain', 'pseudo'])
  })
})
