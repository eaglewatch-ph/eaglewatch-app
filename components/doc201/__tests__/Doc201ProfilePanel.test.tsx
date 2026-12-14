import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
import { render, screen } from '@testing-library/react'
import Doc201ProfilePanel, { type Doc201ProfileEvent } from '../Doc201ProfilePanel'

const ev = (over: Omit<Partial<Doc201ProfileEvent>, 'kind'> & { kind: string }): Doc201ProfileEvent => ({
  id: `e-${Math.random()}`, docKey: 'nbi_clearance', oldExpiry: null, newExpiry: null, occurredOn: '2026-10-30', source: 'import',
  ...over,
} as Doc201ProfileEvent)

const renderPanel = (events: Doc201ProfileEvent[]) =>
  render(<Doc201ProfilePanel row={null} events={events} dataAsOfLabel={null} />)

describe('Doc201ProfilePanel history', () => {
  it('titles the section "201 history (n)"', () => {
    renderPanel([ev({ kind: 'new_record', newExpiry: '2027-01-01' })])
    expect(screen.getByText('201 history (1)')).toBeTruthy()
    expect(screen.queryByText(/Import history/)).toBeNull()
  })

  it('manual edit with no old date reads "Added by hand" with — → new', () => {
    renderPanel([ev({ kind: 'manual_edit', source: 'hand', oldExpiry: null, newExpiry: '2027-01-01' })])
    const label = screen.getByText('Added by hand')
    expect(label.className).toContain('text-blue-700')
    expect(label.parentElement?.textContent).toMatch(/→/)
    expect(label.parentElement?.textContent).not.toMatch(/via renewal/)
  })

  it('manual edit with no new date reads "Cleared by hand" with old → —', () => {
    renderPanel([ev({ kind: 'manual_edit', source: 'hand', oldExpiry: '2026-01-01', newExpiry: null })])
    const label = screen.getByText('Cleared by hand')
    expect(label.className).toContain('text-blue-700')
    expect(label.parentElement?.textContent).toMatch(/→\s*—/)
  })

  it('manual edit with both dates reads "Edited by hand" with old → new', () => {
    renderPanel([ev({ kind: 'manual_edit', source: 'hand', oldExpiry: '2026-01-01', newExpiry: '2027-01-01' })])
    const label = screen.getByText('Edited by hand')
    expect(label.className).toContain('text-blue-700')
    const old = label.parentElement?.querySelector('.line-through')
    expect(old).toBeTruthy()
    expect(label.parentElement?.textContent).toMatch(/→/)
  })

  it('an unknown kind renders a neutral "Changed" label instead of crashing', () => {
    renderPanel([ev({ kind: 'something_new', newExpiry: '2027-01-01' })])
    const label = screen.getByText('Changed')
    expect(label.className).toContain('text-gray-500')
  })

  it('existing kinds are unchanged', () => {
    renderPanel([
      ev({ kind: 'renewed', source: 'renewal', oldExpiry: '2026-01-01', newExpiry: '2027-01-01' }),
      ev({ kind: 'newly_expired', oldExpiry: '2026-01-01', newExpiry: '2026-01-01' }),
      ev({ kind: 'new_record', newExpiry: '2027-01-01' }),
    ])
    expect(screen.getByText('Renewed').className).toContain('text-green-700')
    expect(screen.getByText('Newly expired').className).toContain('text-red-700')
    expect(screen.getByText('First recorded').className).toContain('text-gray-500')
    expect(screen.getByText('via renewal')).toBeTruthy()
  })
})

describe('Doc201ProfilePanel history read error', () => {
  // Catches: a failed history read passed down as [] so the panel looks like a guard with no history.
  it('events=null shows "Couldn\'t load the 201 history" and no history list', () => {
    render(<Doc201ProfilePanel row={null} events={null} dataAsOfLabel={null} />)
    expect(screen.getByText(/Couldn.t load the 201 history/)).toBeTruthy()
    expect(screen.queryByText(/^201 history/)).toBeNull()
  })
})

describe('Doc201ProfilePanel records read error', () => {
  // Catches: a failed 201 records read hiding the whole panel, so the history that loaded fine is lost with it (#169).
  it('recordsFailed shows the 201 files alert in place of the grid and still lists the history', () => {
    render(
      <Doc201ProfilePanel
        row={null}
        events={[ev({ kind: 'new_record', newExpiry: '2027-01-01' })]}
        dataAsOfLabel={null}
        recordsFailed
      />,
    )
    expect(screen.getByText(/Couldn.t load the 201 files/)).toBeTruthy()
    expect(screen.queryByText(/No 201 document records/)).toBeNull()
    expect(screen.getByText('201 history (1)')).toBeTruthy()
  })
})
