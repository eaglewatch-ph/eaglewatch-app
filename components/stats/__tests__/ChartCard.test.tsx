/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ChartCard } from '../ChartCard'

const table = { columns: ['Month', 'UIRs'], rows: [['May', 511], ['Jun', 1259]] }

describe('ChartCard', () => {
  it('renders the chart, switches to the table, and exposes the sr summary', () => {
    const onToggle = vi.fn()
    render(
      <ChartCard id="period" title="UIRs per month" tag="client" summary="Volume grew every month." table={table} showTable={false} onToggleTable={onToggle}>
        <div data-testid="chart" />
      </ChartCard>,
    )
    expect(screen.getByTestId('chart')).toBeTruthy()
    expect(screen.getByText('Volume grew every month.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /show as table/i }))
    expect(onToggle).toHaveBeenCalledWith('period')
  })
  it('renders the table when showTable is on', () => {
    render(<ChartCard id="period" title="t" table={table} showTable onToggleTable={() => {}}><div /></ChartCard>)
    expect(screen.getByRole('table')).toBeTruthy()
    expect(screen.getByText('1,259')).toBeTruthy()
  })
  // Both `children` and the table render only under state==='ready', but the toggle
  // was rendered unconditionally: on every empty card it was a visible, focusable
  // control that did nothing at all when pressed. Seen live on "Repeat issues".
  it.each(['empty', 'loading', 'error'] as const)('offers no table toggle when state is %s', (state) => {
    render(<ChartCard id="x" title="t" table={table} onToggleTable={() => {}} state={state}><div /></ChartCard>)
    expect(screen.queryByRole('button', { name: /show as table/i })).toBeNull()
  })
  it('still offers the toggle when the card is ready', () => {
    render(<ChartCard id="x" title="t" table={table} onToggleTable={() => {}} state="ready"><div /></ChartCard>)
    expect(screen.getByRole('button', { name: /show as table/i })).toBeTruthy()
  })

  it('renders empty and error states', () => {
    const { rerender } = render(<ChartCard id="x" title="t" state="empty"><div /></ChartCard>)
    expect(screen.getByText(/no uirs match/i)).toBeTruthy()
    rerender(<ChartCard id="x" title="t" state="error" onRetry={() => {}}><div /></ChartCard>)
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy()
  })
})

// ── The summary must describe data the card actually has ────────────────────
// The sr-only block used to sit ABOVE the four state branches, so it rendered in
// all of them: a screen reader heard a confident data sentence immediately
// before the visible words "This card didn't load". Every card on both
// statistics dashboards renders through this shell, so this was 31 cards.
//
// These assertions are deliberately behavioural rather than a static guard over
// ChartCard's source: the rule is one component's contract, and a test can state
// the contract in the terms it is actually about (what a reader is told) instead
// of in terms of where a JSX block sits relative to a branch.
describe('ChartCard — the sr-only summary is gated on having data', () => {
  const basis = { face: 'by date filed', sentence: 'Counted by the date the report was filed.' }

  it.each(['empty', 'loading', 'error'] as const)('does not announce the data summary when state is %s', (state) => {
    render(
      <ChartCard id="x" title="t" summary="Three sites are below target." basis={basis} state={state} table={table} onToggleTable={() => {}}>
        <div />
      </ChartCard>,
    )
    expect(screen.queryByText('Three sites are below target.')).toBeNull()
    // …but the BASIS still announces. It names the cohort and the date the card
    // is built on, which is equally true when the data never arrived, and it is
    // the only thing telling a reader what the card WOULD have shown.
    expect(screen.getByText(basis.sentence)).toBeTruthy()
  })

  it('announces the summary once the data is there', () => {
    render(
      <ChartCard id="x" title="t" summary="Three sites are below target." basis={basis} state="ready" table={table} onToggleTable={() => {}}>
        <div />
      </ChartCard>,
    )
    expect(screen.getByText('Three sites are below target.')).toBeTruthy()
    expect(screen.getByText(basis.sentence)).toBeTruthy()
  })

  it('marks the loading state busy and says so, like TieredSection.SectionSkeleton', () => {
    const { container } = render(<ChartCard id="x" title="t" state="loading" table={table} onToggleTable={() => {}}><div /></ChartCard>)
    expect(container.querySelector('[aria-busy="true"][aria-live="polite"]')).toBeTruthy()
    expect(screen.getByText('Loading this card…')).toBeTruthy()
  })
})
