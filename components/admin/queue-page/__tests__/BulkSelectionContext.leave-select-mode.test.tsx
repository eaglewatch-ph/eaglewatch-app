// @vitest-environment jsdom
// Leaving select mode ("Done selecting") must drop the selection, so the old
// ticks and the bulk bar's old count don't reappear the next time Select is
// pressed — in ids-mode AND in filter-mode ("select all matching").
import { describe, it, expect, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { BulkSelectionProvider, useBulkSelection } from '../BulkSelectionContext'

afterEach(cleanup)

function Probe() {
  const s = useBulkSelection()
  return (
    <div>
      <span data-testid="count">{s.count}</span>
      <span data-testid="mode">{s.selectionMode}</span>
      <span data-testid="effective">{s.effectiveCount}</span>
      <span data-testid="a">{String(s.isSelected('a'))}</span>
      <button onClick={() => s.toggle('a', 'k')}>tick a</button>
      <button
        onClick={() =>
          s.enterFilterMode({ filter: { q: 'x' }, totalMatching: 40, filterSummary: 'q=x' })
        }
      >
        select all matching
      </button>
    </div>
  )
}

function Harness({ startOn = true }: { startOn?: boolean }) {
  const [bulkMode, setBulkMode] = useState(startOn)
  return (
    <BulkSelectionProvider bulkMode={bulkMode}>
      <button onClick={() => setBulkMode((v) => !v)}>toggle</button>
      <Probe />
    </BulkSelectionProvider>
  )
}

const text = (id: string) => screen.getByTestId(id).textContent

describe('BulkSelectionProvider: leaving select mode', () => {
  it('ids-mode: ticks are gone after Done selecting → Select again', () => {
    render(<Harness />)
    fireEvent.click(screen.getByText('tick a'))
    expect(text('count')).toBe('1')
    expect(text('a')).toBe('true')

    fireEvent.click(screen.getByText('toggle')) // Done selecting
    fireEvent.click(screen.getByText('toggle')) // Select again
    expect(text('count')).toBe('0')
    expect(text('a')).toBe('false')
    expect(text('effective')).toBe('0')
  })

  it('filter-mode: "all matching" is dropped too', () => {
    render(<Harness />)
    fireEvent.click(screen.getByText('select all matching'))
    expect(text('mode')).toBe('filter')
    expect(text('effective')).toBe('40')

    fireEvent.click(screen.getByText('toggle'))
    fireEvent.click(screen.getByText('toggle'))
    expect(text('mode')).toBe('ids')
    expect(text('effective')).toBe('0')
  })

  it('does not clear while select mode stays on', () => {
    render(<Harness />)
    fireEvent.click(screen.getByText('tick a'))
    expect(text('count')).toBe('1')
  })

  it('opening select mode (false → true) does not wipe anything', () => {
    render(<Harness startOn={false} />)
    fireEvent.click(screen.getByText('toggle'))
    fireEvent.click(screen.getByText('tick a'))
    expect(text('count')).toBe('1')
  })
})
