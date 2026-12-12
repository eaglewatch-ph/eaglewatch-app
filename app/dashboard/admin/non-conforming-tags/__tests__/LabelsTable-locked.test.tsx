import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../actions', () => ({ createLabel: vi.fn(), updateLabel: vi.fn(), deleteLabel: vi.fn() }))

import LabelsTable, { type LabelRow } from '../labels/LabelsTable'
import { NCT_LABEL_LOCKED_MESSAGE } from '../label-errors'

const rows: LabelRow[] = [
  { id: 'a', label: 'Rehire clearance', sort_order: 1, active: true, tag_count: 4, locked: true },
  { id: 'b', label: 'No ID', sort_order: 2, active: true, tag_count: 0, locked: false },
]

describe('LabelsTable locked rows', () => {
  it('a locked row has no label input and no Delete, but keeps its Active toggle and sort order', () => {
    render(<LabelsTable rows={rows} canEdit />)
    const locked = screen.getByText('Rehire clearance').closest('tr') as HTMLElement
    expect(within(locked).queryByDisplayValue('Rehire clearance')).toBeNull()
    expect(within(locked).queryByRole('textbox')).toBeNull()
    expect(within(locked).queryByRole('button', { name: 'Delete' })).toBeNull()
    expect(within(locked).getByRole('checkbox')).toBeEnabled()
    expect(within(locked).getByRole('spinbutton')).toBeEnabled()
    expect(within(locked).getByTitle(NCT_LABEL_LOCKED_MESSAGE)).toBeTruthy()
  })

  it('an unlocked row keeps the input and Delete', () => {
    render(<LabelsTable rows={rows} canEdit />)
    const open = screen.getByDisplayValue('No ID').closest('tr') as HTMLElement
    expect(within(open).getByRole('button', { name: 'Delete' })).toBeTruthy()
  })
})
