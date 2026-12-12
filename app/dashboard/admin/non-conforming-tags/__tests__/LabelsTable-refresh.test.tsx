import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../actions', () => ({ createLabel: vi.fn(), updateLabel: vi.fn(), deleteLabel: vi.fn() }))

import LabelsTable, { type LabelRow } from '../labels/LabelsTable'

const row = (id: string, label: string, locked = false): LabelRow => ({ id, label, sort_order: 1, active: true, tag_count: 0, locked })

// router.refresh() re-renders the page with fresh `rows`; an undo that brings a label back must SHOW it (Codex recheck P2).
describe('LabelsTable follows its rows prop', () => {
  it('a restored label appears after a refresh (rerender with the new rows)', () => {
    const { rerender } = render(<LabelsTable rows={[row('b', 'Tardy')]} canEdit />)
    expect(screen.queryByDisplayValue('Late')).toBeNull()
    rerender(<LabelsTable rows={[row('a', 'Late'), row('b', 'Tardy')]} canEdit />)
    expect(screen.getByDisplayValue('Late')).toBeTruthy()
    expect(screen.getByDisplayValue('Tardy')).toBeTruthy()
  })

  it('a restored LOCKED label shows as text', () => {
    const { rerender } = render(<LabelsTable rows={[row('b', 'Tardy')]} canEdit />)
    rerender(<LabelsTable rows={[row('k', 'Incomplete', true), row('b', 'Tardy')]} canEdit />)
    expect(screen.getByText('Incomplete')).toBeTruthy()
  })

  it('a merged-away label disappears after a refresh', () => {
    const { rerender } = render(<LabelsTable rows={[row('a', 'Late'), row('b', 'Tardy')]} canEdit />)
    rerender(<LabelsTable rows={[row('b', 'Tardy')]} canEdit />)
    expect(screen.queryByDisplayValue('Late')).toBeNull()
  })
})
