// __tests__/components/admin/queue-page/PaginationFooter.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'

// Prev/Next now use client-side router.push({ scroll: false }) instead of
// <a href> so the section updates in place without scrolling to the top.
// Mock the App Router so useRouter() resolves in the test environment.
const pushMock = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}))

beforeEach(() => {
  pushMock.mockClear()
})

describe('PaginationFooter', () => {
  it('renders the X–Y of Z math correctly for a middle page', () => {
    render(
      <PaginationFooter page={3} perPage={10} total={47} prevHref="?p=2" nextHref="?p=4" onPerPageChange={() => {}} />,
    )
    expect(screen.getByText('21')).toBeInTheDocument()
    expect(screen.getByText('30')).toBeInTheDocument()
    expect(screen.getByText('47')).toBeInTheDocument()
  })

  it('clamps "to" to total on the last page', () => {
    render(
      <PaginationFooter page={5} perPage={10} total={47} prevHref="?p=4" nextHref={null} onPerPageChange={() => {}} />,
    )
    expect(screen.getByText('41')).toBeInTheDocument()
    // "47" appears twice (as both "to" and "total") — use getAllByText
    expect(screen.getAllByText('47')[0]).toBeInTheDocument()
  })

  it('renders nothing when there is only one page (single-page sections do not need pagination)', () => {
    const { container } = render(
      <PaginationFooter page={1} perPage={10} total={0} prevHref={null} nextHref={null} onPerPageChange={() => {}} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when total fits on the first page', () => {
    const { container } = render(
      <PaginationFooter page={1} perPage={10} total={5} prevHref={null} nextHref={null} onPerPageChange={() => {}} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('disables Prev when prevHref is null', () => {
    render(
      <PaginationFooter page={1} perPage={10} total={47} prevHref={null} nextHref="?p=2" onPerPageChange={() => {}} />,
    )
    const prev = screen.getByText(/Prev/).closest('button')!
    expect(prev).toBeDisabled()
  })

  it('soft-navigates with scroll:false (no full reload, keeps scroll) on Next click', () => {
    render(
      <PaginationFooter page={3} perPage={10} total={47} prevHref="?p=2" nextHref="?p=4" onPerPageChange={() => {}} />,
    )
    fireEvent.click(screen.getByText(/Next/))
    expect(pushMock).toHaveBeenCalledWith('?p=4', { scroll: false })
  })

  it('does not navigate when the disabled direction is clicked', () => {
    render(
      <PaginationFooter page={1} perPage={10} total={47} prevHref={null} nextHref="?p=2" onPerPageChange={() => {}} />,
    )
    fireEvent.click(screen.getByText(/Prev/))
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('calls onPerPageChange with the parsed number on select', () => {
    const onChange = vi.fn()
    render(
      <PaginationFooter page={1} perPage={10} total={47} prevHref={null} nextHref="?p=2" onPerPageChange={onChange} />,
    )
    const select = screen.getByRole('combobox') as HTMLSelectElement
    fireEvent.change(select, { target: { value: '25' } })
    expect(onChange).toHaveBeenCalledWith(25)
  })

  it('shows no page buttons unless onPageSelect is given', () => {
    render(<PaginationFooter page={1} perPage={10} total={47} prevHref={null} nextHref="?p=2" onPerPageChange={() => {}} />)
    expect(screen.queryByRole('navigation', { name: 'Pages' })).toBeNull()
  })

  it('page buttons: current page marked, ellipses for gaps, a click selects that page, the current page does nothing', () => {
    const onPageSelect = vi.fn()
    render(<PaginationFooter page={6} perPage={10} total={120} prevHref="?p=5" nextHref="?p=7" onPerPageChange={() => {}} onPageSelect={onPageSelect} />)
    const nav = screen.getByRole('navigation', { name: 'Pages' })
    expect(nav.textContent).toBe('1…567…12')
    expect(screen.getByRole('button', { name: 'Page 6' })).toHaveAttribute('aria-current', 'page')
    fireEvent.click(screen.getByRole('button', { name: 'Page 12' }))
    expect(onPageSelect).toHaveBeenCalledWith(12)
    onPageSelect.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Page 6' }))
    expect(onPageSelect).not.toHaveBeenCalled()
  })

  it('labels a per-page option through perPageLabel', () => {
    render(<PaginationFooter page={1} perPage={10} total={47} perPageOptions={[10, 100000]} perPageLabel={(n) => (n === 100000 ? 'All' : String(n))} onPerPageChange={() => {}} />)
    expect(screen.getByRole('option', { name: 'All' })).toHaveValue('100000')
  })

  it('hides the per-page select when the server supports one size only (#3129), keeping the count and Prev/Next', () => {
    render(<PaginationFooter page={1} perPage={25} total={26} prevHref={null} nextHref="?p=2" perPageOptions={[25]} onPerPageChange={() => {}} />)
    expect(screen.getByText('Showing', { exact: false }).textContent).toBe('Showing 1–25 of 26')
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByText('Per page')).toBeNull()
    expect(screen.getByText(/Next/).closest('button')).not.toBeDisabled()
  })

  it('keeps the per-page select with the default options', () => {
    render(<PaginationFooter page={1} perPage={25} total={26} prevHref={null} nextHref="?p=2" onPerPageChange={() => {}} />)
    expect(screen.getByRole('combobox')).toBeInTheDocument()
    expect(screen.getByText('Per page')).toBeInTheDocument()
  })
})
