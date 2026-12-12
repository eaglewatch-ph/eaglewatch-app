import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import ResponsiveTable from '../ResponsiveTable'
import type { RTColumn } from '../mapping'

// Pins the DOM every existing ResponsiveTable page gets today (cardVariant omitted). Catches a silent
// change to the ~15 live list pages when the opt-in list view is added.
type Row = { id: string; name: string; code: string; note: string | null; internal: string }
const rows: Row[] = [
  { id: '1', name: 'Alpha', code: 'A-1', note: 'Has a note', internal: 'x' },
  { id: '2', name: 'Bravo', code: 'B-2', note: null, internal: 'y' },
]
const columns: RTColumn<Row>[] = [
  { id: 'name', label: 'Name', render: (r) => r.name, card: 'primary' },
  { id: 'code', label: 'Code', render: (r) => r.code },
  { id: 'note', label: 'Note', render: (r) => r.note ?? '—', cardRender: (r) => r.note },
  { id: 'internal', label: 'Internal', render: (r) => r.internal, card: 'hidden' },
  { id: 'menu', label: '', render: () => 'Open', card: 'actions' },
]

describe('ResponsiveTable default DOM', () => {
  it('view="cards" markup is unchanged', () => {
    const { container } = render(<ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} view="cards" />)
    expect(container.innerHTML).toMatchSnapshot()
  })
  it('view="table" markup is unchanged', () => {
    const { container } = render(<ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} view="table" />)
    expect(container.innerHTML).toMatchSnapshot()
  })
  it('no view (responsive) markup is unchanged', () => {
    const { container } = render(<ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} />)
    expect(container.innerHTML).toMatchSnapshot()
  })
})
