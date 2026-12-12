import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import Doc201HistoryList from '../Doc201HistoryList'
import type { Doc201ProfileEvent } from '../Doc201ProfilePanel'
import { DOC201_PROFILE_EVENT_CAP } from '@/lib/doc201/renewal-events'

let n = 0
const ev = (over: Partial<Doc201ProfileEvent>): Doc201ProfileEvent => ({
  id: `e-${++n}`, kind: 'renewed', docKey: 'nbi_clearance', oldExpiry: '2026-01-01', newExpiry: '2027-01-01',
  occurredOn: '2026-10-30', source: 'import', ...over,
})

const mixed = () => [
  ev({ kind: 'manual_edit', source: 'hand' }),
  ev({ source: 'import' }),
  ev({ source: 'import' }),
  ev({ source: 'renewal' }),
]

const chip = (name: RegExp) => screen.getByRole('button', { name })

describe('Doc201HistoryList source filter', () => {
  it('shows per-source counts and everything by default', () => {
    render(<Doc201HistoryList events={mixed()} />)
    expect(chip(/^All \(4\)/).getAttribute('aria-pressed')).toBe('true')
    expect(chip(/^By hand \(1\)/)).toBeTruthy()
    expect(chip(/^Import \(2\)/)).toBeTruthy()
    expect(chip(/^Renewal \(1\)/)).toBeTruthy()
    expect(screen.getByText('201 history (4)')).toBeTruthy()
    expect(screen.queryByText(/Latest \d+ entries/)).toBeNull()
  })

  it('filters rows, flips aria-pressed and reads "shown / total" in the summary', () => {
    render(<Doc201HistoryList events={mixed()} />)
    fireEvent.click(chip(/^By hand/))
    expect(chip(/^By hand/).getAttribute('aria-pressed')).toBe('true')
    expect(chip(/^All/).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByText('201 history (1 / 4)')).toBeTruthy()
    expect(screen.getAllByText('Edited by hand')).toHaveLength(1)
    expect(screen.queryByText('Renewed')).toBeNull()

    fireEvent.click(chip(/^Import/))
    expect(screen.getByText('201 history (2 / 4)')).toBeTruthy()
    expect(screen.getAllByText('Renewed')).toHaveLength(2)
    expect(screen.queryByText('via renewal')).toBeNull()

    fireEvent.click(chip(/^All/))
    expect(screen.getByText('201 history (4)')).toBeTruthy()
  })

  it('disables a chip whose source has no entries', () => {
    render(<Doc201HistoryList events={[ev({ source: 'import' })]} />)
    expect((chip(/^By hand \(0\)/) as HTMLButtonElement).disabled).toBe(true)
    expect((chip(/^Renewal \(0\)/) as HTMLButtonElement).disabled).toBe(true)
    expect((chip(/^Import \(1\)/) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says "Latest 100 entries" only when a full page came back', () => {
    const full = Array.from({ length: DOC201_PROFILE_EVENT_CAP }, () => ev({}))
    const { unmount } = render(<Doc201HistoryList events={full} />)
    expect(screen.getByText('Latest 100 entries')).toBeTruthy()
    unmount()
    render(<Doc201HistoryList events={full.slice(1)} />)
    expect(screen.queryByText(/Latest \d+ entries/)).toBeNull()
  })

  it('shows "issued <date>" only for an event that carries a new_issue_date', () => {
    render(<Doc201HistoryList events={[
      ev({ docKey: 'lesc', newIssueDate: '2026-11-03' }),
      ev({ docKey: 'lesc', newIssueDate: null }),
      ev({ docKey: 'lesc' }),
    ]} />)
    expect(screen.getAllByText(/^issued /)).toHaveLength(1)
    expect(screen.getByText('issued Nov 3, 2026')).toBeTruthy()
  })
})
