import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, createEvent, cleanup, act } from '@testing-library/react'
import type { ComponentProps } from 'react'
import FilterBar from '@/components/admin/queue-page/FilterBar'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/dashboard/admin/test',
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

// DetachmentPicker drags in the browser Supabase client (needs env). None of
// these tests render the picker, so stub the module.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: () => null,
}))

const SEARCH = { placeholder: 'Search by name…', defaultValue: '', label: 'Detachment' }

function renderBar(searchValue: string, onSearchChange: (v: string) => void) {
  return render(
    <FilterBar
      search={SEARCH}
      searchValue={searchValue}
      onSearchChange={onSearchChange}
      detachmentId={null}
      onDetachmentChange={() => {}}
    />,
  )
}

function input() {
  // Desktop + mobile instances both render; the first is desktop.
  return screen.getAllByLabelText('Detachment')[0] as HTMLInputElement
}

describe('FilterBar search draft', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); cleanup() })

  it('debounces to one commit per typing pause', async () => {
    const onSearchChange = vi.fn()
    renderBar('', onSearchChange)
    fireEvent.change(input(), { target: { value: 'cel' } })
    fireEvent.change(input(), { target: { value: 'cela' } })
    expect(onSearchChange).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
    expect(onSearchChange).toHaveBeenCalledWith('cela')
  })

  it('does not wipe keystrokes typed while the committed value round-trips', async () => {
    const onSearchChange = vi.fn()
    const { rerender } = renderBar('', onSearchChange)

    fireEvent.change(input(), { target: { value: 'celadoner' } })
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onSearchChange).toHaveBeenCalledWith('celadoner')

    // The user keeps typing while the RSC fetch for 'celadoner' is in flight.
    fireEvent.change(input(), { target: { value: 'celadoner r' } })

    // The fetch lands: the parent now echoes back the value we just committed.
    rerender(
      <FilterBar
        search={SEARCH}
        searchValue="celadoner"
        onSearchChange={onSearchChange}
        detachmentId={null}
        onDetachmentChange={() => {}}
      />,
    )

    expect(input().value).toBe('celadoner r')
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onSearchChange).toHaveBeenLastCalledWith('celadoner r')
  })

  it('adopts an external change (reset filters / saved view / back button)', async () => {
    const onSearchChange = vi.fn()
    const { rerender } = renderBar('', onSearchChange)
    fireEvent.change(input(), { target: { value: 'celadoner' } })
    await act(async () => { vi.advanceTimersByTime(300) })

    // The commit lands in the URL and echoes back (ignored — see above)…
    rerender(
      <FilterBar
        search={SEARCH}
        searchValue="celadoner"
        onSearchChange={onSearchChange}
        detachmentId={null}
        onDetachmentChange={() => {}}
      />,
    )
    // …then something outside the field clears it.
    rerender(
      <FilterBar
        search={SEARCH}
        searchValue=""
        onSearchChange={onSearchChange}
        detachmentId={null}
        onDetachmentChange={() => {}}
      />,
    )

    expect(input().value).toBe('')
    // Adopting an external value must not bounce a commit back up.
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
  })

  it('Enter commits immediately without a second debounced commit', async () => {
    const onSearchChange = vi.fn()
    renderBar('', onSearchChange)
    fireEvent.change(input(), { target: { value: 'cela' } })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
  })

  it('Escape clears the field and commits the cleared search', async () => {
    const onSearchChange = vi.fn()
    renderBar('', onSearchChange)
    fireEvent.change(input(), { target: { value: 'cela' } })
    const escape = createEvent.keyDown(input(), { key: 'Escape' })
    fireEvent(input(), escape)

    expect(input().value).toBe('')
    expect(onSearchChange).toHaveBeenCalledTimes(1)
    expect(onSearchChange).toHaveBeenCalledWith('')
    // Consumed, so the mobile sheet's Escape handler leaves the sheet open.
    expect(escape.defaultPrevented).toBe(true)
    // The cleared value was committed outright — no debounced echo behind it.
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
  })

  it('Escape on an already-empty desktop field releases focus for row shortcuts', () => {
    const onSearchChange = vi.fn()
    renderBar('', onSearchChange)
    input().focus()
    expect(document.activeElement).toBe(input())

    fireEvent.keyDown(input(), { key: 'Escape' })

    expect(document.activeElement).not.toBe(input())
    expect(onSearchChange).not.toHaveBeenCalled()
  })

  it('keeps the caret in place when an external change is adopted mid-edit', () => {
    const onSearchChange = vi.fn()
    const { rerender } = renderBar('', onSearchChange)
    fireEvent.change(input(), { target: { value: 'celadoner' } })
    input().focus()
    input().setSelectionRange(4, 4)

    // A saved view / back button swaps the query out from under the caret.
    rerender(
      <FilterBar
        search={SEARCH}
        searchValue="celadoner main"
        onSearchChange={onSearchChange}
        detachmentId={null}
        onDetachmentChange={() => {}}
      />,
    )

    expect(input().value).toBe('celadoner main')
    expect(input().selectionStart).toBe(4) // not slammed to the end
  })
})

// Failure caught (#2630): with a search chip showing, typing in the box and clicking the chip's X (or Clear all) inside the 300 ms debounce
// let the pending timer commit the typed draft afterwards, putting q back in the URL right after the clear.
describe('QueuePageShell: clearing the search chip cancels the pending search commit', () => {
  type Row = { id: string }
  const onClear = vi.fn()
  const onClearAll = vi.fn()
  const onSearchCommit = vi.fn()
  function renderShell(linkChip = false, extra: { sections?: ComponentProps<typeof QueuePageShell<Row>>['sections']; onClearFilters?: () => void } = {}) {
    const config: QueuePageConfig<Row> = {
      title: 'Test',
      statusTaxonomy: [{ id: 'pending', label: 'Pending', tone: 'pending' }],
      allowedTransitions: { pending: [] },
      transitionsRequiringReason: new Set(),
      transitionsWithOptionalReason: new Set(),
      columns: [{ id: 'id', label: 'Id', render: (r) => <span>{r.id}</span> }],
      mobileFields: { primary: (r) => <span>{r.id}</span>, secondary: () => null },
      filterConfig: { search: SEARCH },
      onTransition: async () => ({ ok: true }),
      resultSummary: {
        sectionTotals: [0],
        activeFilters: [{ key: 'q', label: 'old', clearHref: '/dashboard/admin/test?tab=x', ...(linkChip ? {} : { onClear }) }],
        clearAllHref: '/dashboard/admin/test?tab=x',
        ...(linkChip ? {} : { onClearAll }),
      },
    }
    // Under vitest next/link is the pages-router Link (the app build swaps in the app-dir one): it runs onNavigate only for an unmodified click, and only with a router mounted.
    return render(
      <RouterContext.Provider value={{ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(async () => {}) } as never}>
      <QueuePageShell<Row>
        config={config}
        sections={[]}
        getRowId={(r) => r.id}
        getRowKind={() => 'pending'}
        searchValue="old"
        activePillId={null}
        detachmentId={null}
        onSearchCommit={onSearchCommit}
        onPillCommit={() => {}}
        onDetachmentCommit={() => {}}
        onPerPageCommit={() => {}}
        {...extra}
      />
      </RouterContext.Provider>,
    )
  }
  beforeEach(() => {
    vi.useFakeTimers()
    onClear.mockReset(); onClearAll.mockReset(); onSearchCommit.mockReset()
    window.matchMedia = ((q: string) => ({
      matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
  })

  it.each([
    ['the chip X', () => screen.getByRole('button', { name: 'Remove old filter' }), onClear],
    ['Clear all', () => screen.getByRole('button', { name: 'Clear all filters' }), onClearAll],
  ] as const)('%s clicked within the debounce drops the typed draft', async (_n, target, handler) => {
    renderShell()
    fireEvent.change(input(), { target: { value: 'new' } })
    fireEvent.click(target())
    expect(handler).toHaveBeenCalledTimes(1)
    expect(input().value).toBe('')
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(onSearchCommit).not.toHaveBeenCalled()
  })
  // Failure caught (#3284 R1-B1): a Cmd/Ctrl-click on a Link chip opens the cleared list in a NEW tab, but the reset ran from onClick and also
  // emptied this tab's field and cancelled its pending commit while its URL still carried q.
  it.each([
    ['the chip X', 'Remove old filter'],
    ['Clear all', 'Clear all filters'],
  ])('a modified click on a link for %s leaves this tab\'s draft and pending commit alone; a plain click clears them', async (_n, name) => {
    renderShell(true)
    fireEvent.change(input(), { target: { value: 'new' } })
    fireEvent.click(screen.getByRole('link', { name }), { metaKey: true })
    expect(input().value).toBe('new')
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onSearchCommit).toHaveBeenCalledWith('new')

    onSearchCommit.mockClear()
    fireEvent.change(input(), { target: { value: 'newer' } })
    fireEvent.click(screen.getByRole('link', { name }))
    expect(input().value).toBe('')
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(onSearchCommit).not.toHaveBeenCalled()
  })
  // Failure caught: an empty section's "Clear filters" left the search being typed alive, so the debounce put q back onto the cleared URL.
  it('an empty section\'s Clear filters clicked within the debounce drops the typed draft', async () => {
    const onClearFilters = vi.fn()
    renderShell(false, {
      onClearFilters,
      sections: [{ taxonomy: { id: 'pending', label: 'Pending', tone: 'pending' }, rows: [], totalRows: 0, page: 1, perPage: 25, prevHref: null, nextHref: null }],
    })
    fireEvent.change(input(), { target: { value: 'new' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(onClearFilters).toHaveBeenCalledTimes(1)
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(onSearchCommit).not.toHaveBeenCalled()
    expect(input().value).toBe('')
  })
})
