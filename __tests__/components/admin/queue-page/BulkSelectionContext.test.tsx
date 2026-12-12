// __tests__/components/admin/queue-page/BulkSelectionContext.test.tsx
import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import {
  BulkSelectionProvider,
  useBulkSelection,
} from '@/components/admin/queue-page/BulkSelectionContext'

function Probe() {
  const s = useBulkSelection()
  return (
    <div>
      <span data-testid="mode">{s.selectionMode}</span>
      <span data-testid="eff">{s.effectiveCount}</span>
      <span data-testid="a-selected">{String(s.isSelected('a'))}</span>
      <span data-testid="sel">{JSON.stringify(s.buildSelection())}</span>
      <button onClick={() => s.toggle('a', 'guard')}>toggle-a</button>
      <button onClick={() => s.toggle('b', 'guard')}>toggle-b</button>
      <button onClick={() => s.enterFilterMode({ filter: { status: 'active' }, totalMatching: 1860, filterSummary: 'Active' })}>enter</button>
      <button onClick={() => s.exitFilterMode()}>exit</button>
      <button onClick={() => s.clear()}>clear</button>
    </div>
  )
}

function setup() {
  return render(
    <BulkSelectionProvider bulkMode>
      <Probe />
    </BulkSelectionProvider>,
  )
}

describe('BulkSelectionContext — ids-mode (unchanged behavior)', () => {
  it('toggles ids on/off and reports effective count + selection descriptor', () => {
    setup()
    expect(screen.getByTestId('mode').textContent).toBe('ids')
    fireEvent.click(screen.getByText('toggle-a'))
    fireEvent.click(screen.getByText('toggle-b'))
    expect(screen.getByTestId('eff').textContent).toBe('2')
    expect(screen.getByTestId('a-selected').textContent).toBe('true')
    expect(JSON.parse(screen.getByTestId('sel').textContent!)).toEqual({ mode: 'ids', ids: ['a', 'b'] })
    fireEvent.click(screen.getByText('toggle-a'))
    expect(screen.getByTestId('eff').textContent).toBe('1')
  })
})

describe('BulkSelectionContext — filter-mode', () => {
  it('selects everything matching; unticking a row adds it to excludedIds', () => {
    setup()
    fireEvent.click(screen.getByText('enter'))
    expect(screen.getByTestId('mode').textContent).toBe('filter')
    expect(screen.getByTestId('eff').textContent).toBe('1860')
    expect(screen.getByTestId('a-selected').textContent).toBe('true')
    fireEvent.click(screen.getByText('toggle-a'))
    expect(screen.getByTestId('a-selected').textContent).toBe('false')
    expect(screen.getByTestId('eff').textContent).toBe('1859')
    expect(JSON.parse(screen.getByTestId('sel').textContent!)).toEqual({
      mode: 'filter', filter: { status: 'active' }, excludedIds: ['a'],
    })
  })

  it('exitFilterMode reverts to the prior ids selection', () => {
    setup()
    fireEvent.click(screen.getByText('toggle-a'))
    fireEvent.click(screen.getByText('enter'))
    expect(screen.getByTestId('mode').textContent).toBe('filter')
    fireEvent.click(screen.getByText('exit'))
    expect(screen.getByTestId('mode').textContent).toBe('ids')
    expect(screen.getByTestId('eff').textContent).toBe('1')
  })

  it('clear() resets ids, filter-mode and exclusions', () => {
    setup()
    fireEvent.click(screen.getByText('enter'))
    fireEvent.click(screen.getByText('toggle-a'))
    fireEvent.click(screen.getByText('clear'))
    expect(screen.getByTestId('mode').textContent).toBe('ids')
    expect(screen.getByTestId('eff').textContent).toBe('0')
  })
})
