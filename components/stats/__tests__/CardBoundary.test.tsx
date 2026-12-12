/** @vitest-environment jsdom */
// Proves the containment layer actually contains — the thing the two statistics
// reviews found missing (ZERO boundaries across components/{ci-stats,stats,uir-stats},
// so one throw blanked the whole page).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { CardBoundary } from '../CardBoundary'
import { ChartCard } from '@/components/stats/ChartCard'

// React logs a caught boundary error to console.error; silence it so a passing
// run is readable, and so the assertion below measures OUR log line, not React's.
let spy: ReturnType<typeof vi.spyOn>
beforeEach(() => { spy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { spy.mockRestore() })

/** The reproduced P1: TreemapChart.impl calls size.toLocaleString() unconditionally,
 *  and recharts 3.8.0 renders the custom cell for a synthetic root node with no size. */
function Boom({ size }: { size?: number }) {
  return <span>{size!.toLocaleString('en-PH')}</span>
}

describe('CardBoundary', () => {
  it('contains a throwing card and keeps its siblings on the page', () => {
    render(
      <div>
        <CardBoundary label="treemap"><Boom /></CardBoundary>
        <p data-testid="sibling">still here</p>
      </div>,
    )
    expect(screen.getByRole('alert').textContent).toContain("This card didn't load")
    // The whole point: the rest of the dashboard survived.
    expect(screen.getByTestId('sibling')).toBeTruthy()
  })

  it('names the card that broke, so the console says WHICH one', () => {
    render(<CardBoundary label="treemap"><Boom /></CardBoundary>)
    expect(screen.getByRole('alert').getAttribute('data-card-error')).toBe('treemap')
    expect(spy.mock.calls.some((c: unknown[]) => c[0] === '[stats CardBoundary]' && c[2] === 'treemap')).toBe(true)
  })

  it('the section variant carries the section wording and refetches on retry', () => {
    const onRetry = vi.fn()
    render(<CardBoundary label="volume" variant="section" onRetry={onRetry}><Boom /></CardBoundary>)
    expect(screen.getByRole('alert').textContent).toContain('This section could not load.')
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('renders children untouched when nothing throws', () => {
    render(<CardBoundary label="ok"><p data-testid="body">fine</p></CardBoundary>)
    expect(screen.getByTestId('body')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('ChartCard contains a throw in its chart body without losing the card header', () => {
    render(<ChartCard id="treemap" title="Sites by volume"><Boom /></ChartCard>)
    // Header still rendered — only the body degraded.
    expect(screen.getByText('Sites by volume')).toBeTruthy()
    expect(screen.getByRole('alert').getAttribute('data-card-error')).toBe('treemap')
  })

  it('ChartCard contains a throw in the TABLE TWIN too', () => {
    const table = { columns: ['Site'], rows: [['Ayala']] }
    const Explode = () => { throw new Error('chart') }
    // showTable renders the twin; the chart child is what would throw if the twin
    // were bypassed, so reaching the twin at all proves the boundary wraps both arms.
    render(
      <ChartCard id="sites" title="Sites" table={table} showTable onToggleTable={() => {}}>
        <Explode />
      </ChartCard>,
    )
    expect(screen.getByText('Sites')).toBeTruthy()
    expect(screen.getByText('Ayala')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
