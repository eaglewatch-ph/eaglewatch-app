import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import ResultSummary from '@/components/admin/queue-page/ResultSummary'

afterEach(cleanup)

describe('ResultSummary', () => {
  it('renders the filtered total (pluralized) and a removable chip per active filter', () => {
    render(
      <ResultSummary
        sectionTotals={[1860, 24]}
        activeFilters={[{ key: 'status', label: 'Active', clearHref: '?' }]}
        clearAllHref="?"
        noun="detachment"
      />,
    )
    expect(screen.getByText('1,884')).toBeInTheDocument()
    expect(screen.getByText('detachments')).toBeInTheDocument()
    const remove = screen.getByRole('link', { name: /remove active filter/i })
    expect(remove).toHaveAttribute('href', '?')
    expect(screen.getByRole('link', { name: /clear all filters/i })).toHaveAttribute('href', '?')
  })

  it('keeps the noun singular when exactly one result', () => {
    render(<ResultSummary sectionTotals={[1]} activeFilters={[]} clearAllHref="?" noun="detachment" />)
    expect(screen.getByText('detachment')).toBeInTheDocument()
    expect(screen.queryByText('detachments')).toBeNull()
  })

  it('hides the chips row and Clear-all when there are no active filters', () => {
    render(<ResultSummary sectionTotals={[42]} activeFilters={[]} clearAllHref="?" noun="result" />)
    expect(screen.getByText('42')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /clear all filters/i })).toBeNull()
  })

  it('shows "X of N" when grandTotal exceeds the filtered total', () => {
    render(<ResultSummary sectionTotals={[34]} activeFilters={[]} clearAllHref="?" noun="detachment" grandTotal={632} />)
    expect(screen.getByText('34')).toBeInTheDocument()
    expect(screen.getByText('632')).toBeInTheDocument()
    expect(screen.getByText(/detachments/)).toBeInTheDocument()
  })

  it('omits the denominator when nothing is filtered (total === grandTotal)', () => {
    render(<ResultSummary sectionTotals={[632]} activeFilters={[]} clearAllHref="?" noun="detachment" grandTotal={632} />)
    expect(screen.queryByText('of')).toBeNull()
  })

  it("a failed section: says the total is only what loaded and drops the denominator", () => {
    render(<ResultSummary sectionTotals={[34, 0]} activeFilters={[]} clearAllHref="?" noun="DMC" grandTotal={632} incomplete />)
    expect(screen.getByText("34")).toBeInTheDocument()
    expect(screen.getByText(/some sections couldn.t load/)).toBeInTheDocument()
    expect(screen.queryByText("632")).toBeNull()
  })

  it("not incomplete: no load note", () => {
    render(<ResultSummary sectionTotals={[34]} activeFilters={[]} clearAllHref="?" noun="DMC" grandTotal={632} />)
    expect(screen.queryByText(/couldn.t load/)).toBeNull()
  })
})
