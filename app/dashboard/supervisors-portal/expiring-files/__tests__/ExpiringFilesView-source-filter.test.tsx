import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

// Newly Renewed source chips: filter -> sort -> paginate, page reset, and the ?src= seed / write-back.
const h = vi.hoisted(() => ({ search: '' as string, writes: [] as URLSearchParams[] }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    readParams: () => new URLSearchParams(h.search),
    writeParams: (mutate: (sp: URLSearchParams) => void) => {
      const sp = new URLSearchParams(h.search)
      mutate(sp)
      h.writes.push(sp)
    },
  }),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../actions', () => ({ withdrawDoc201Renewal: vi.fn() }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({ default: () => null }))

import ExpiringFilesView from '../ExpiringFilesView'

type Source = 'hand' | 'import' | 'renewal'
const renewed = (n: number, source: Source, prefix: string) =>
  Array.from({ length: n }, (_, i) => ({
    guard: { id: `${prefix}-${i}`, fullName: `${prefix} Guard ${String(i).padStart(2, '0')}`, guardCode: `${prefix}${i}`, position: null, detachmentId: 'd-1', detachmentName: 'Alpha' },
    docKey: 'nbi_clearance', oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02',
    createdAt: `2026-11-02T0${i % 10}:00:00Z`, source,
  }))
const FRESHNESS = { newestImport: null, newestFileDate: null, types: [], lagging: [] }

function mount(rows: unknown[]) {
  return render(
    <ExpiringFilesView
      expiredRows={[]} expiringRows={[]} renewedRows={rows as never} pendingRows={[]} pendingKeys={[]}
      canSubmit={false} freshness={FRESHNESS as never} today="2026-11-05" isAdmin={false} initialTab="renewed"
      highlightGuardId={null} showDetachment={false} rosterHref="/x" chaseListDetachmentId={null}
    />,
  )
}
const chip = (name: string) => screen.getByRole('button', { name })

beforeEach(() => { h.search = ''; h.writes.length = 0 })

describe('ExpiringFilesView Newly Renewed source chips', () => {
  it('filters the list by source and flips aria-pressed', () => {
    mount([...renewed(2, 'hand', 'Hand'), ...renewed(3, 'import', 'Imp'), ...renewed(1, 'renewal', 'Sub')])
    expect(chip('All').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByText(/Guard \d\d/)).toHaveLength(6)

    fireEvent.click(chip('By hand'))
    expect(chip('By hand').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByText(/^Hand Guard/)).toHaveLength(2)
    expect(screen.queryByText(/^Imp Guard/)).toBeNull()

    fireEvent.click(chip('Renewal'))
    expect(screen.getAllByText(/^Sub Guard/)).toHaveLength(1)
    fireEvent.click(chip('Import'))
    expect(screen.getAllByText(/^Imp Guard/)).toHaveLength(3)
    expect(screen.getByText('3 of 6 match')).toBeTruthy()
  })

  it('goes back to page 1 when the source changes', () => {
    // 30 import rows => 2 pages (25 per page); the By hand rows are on the first page of their own list.
    mount([...renewed(30, 'import', 'Imp'), ...renewed(2, 'hand', 'Hand')])
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(screen.getAllByText(/Guard \d\d/)).toHaveLength(7) // page 2 of 32
    fireEvent.click(chip('By hand'))
    expect(screen.getAllByText(/^Hand Guard/)).toHaveLength(2)
    fireEvent.click(chip('All'))
    expect(screen.getAllByText(/Guard \d\d/)).toHaveLength(25) // back on a full page 1
  })

  it('seeds from ?src= and ignores an unknown value', () => {
    h.search = 'src=hand'
    const first = mount([...renewed(2, 'hand', 'Hand'), ...renewed(2, 'import', 'Imp')])
    expect(chip('By hand').getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText(/^Imp Guard/)).toBeNull()
    first.unmount()

    h.search = 'src=bogus'
    mount([...renewed(2, 'hand', 'Hand'), ...renewed(2, 'import', 'Imp')])
    expect(chip('All').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByText(/^Imp Guard/)).toHaveLength(2)
  })

  it('writes ?src= when a chip is picked and drops it for All', () => {
    h.search = 'tab=renewed'
    const { rerender } = mount([...renewed(1, 'hand', 'Hand'), ...renewed(1, 'import', 'Imp')])
    fireEvent.click(chip('Import'))
    expect(h.writes.at(-1)?.get('src')).toBe('import')

    h.search = 'tab=renewed&src=import'
    rerender(
      <ExpiringFilesView
        expiredRows={[]} expiringRows={[]} renewedRows={[...renewed(1, 'hand', 'Hand'), ...renewed(1, 'import', 'Imp')] as never}
        pendingRows={[]} pendingKeys={[]} canSubmit={false} freshness={FRESHNESS as never} today="2026-11-05" isAdmin={false}
        initialTab="renewed" highlightGuardId={null} showDetachment={false} rosterHref="/x" chaseListDetachmentId={null}
      />,
    )
    fireEvent.click(chip('All'))
    expect(h.writes.at(-1)?.has('src')).toBe(false)
  })

  it('names the empty source when a chip matches nothing', () => {
    mount(renewed(2, 'import', 'Imp'))
    fireEvent.click(chip('By hand'))
    expect(screen.getByText('No by-hand renewals in the last 30 days.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show all sources' }))
    expect(screen.getAllByText(/^Imp Guard/)).toHaveLength(2)
  })
})
