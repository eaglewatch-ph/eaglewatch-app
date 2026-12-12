import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { dialog } from '@/__tests__/helpers/confirm-dialog'

// Stable references: StatusSection re-syncs its expanded row from useSearchParams()
// on every identity change, so a fresh object per render would collapse the row.
const router = { push: vi.fn(), refresh: vi.fn() }
const searchParams = new URLSearchParams()
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/x',
  useRouter: () => router,
  useSearchParams: () => searchParams,
}))
vi.mock('../BulkSelectionContext', () => ({
  useBulkSelection: () => ({ bulkMode: false, isSelected: () => false, toggle: vi.fn(), setMany: vi.fn() }),
}))

import StatusSection from '../StatusSection'

type Row = { id: string; name: string }
const ROWS: Row[] = [{ id: 'r1', name: 'Row One' }]

// Stable identity: StatusSection re-syncs its expanded row whenever expandedContent changes.
const expandedContent = (r: Row) => <div>Details for {r.name}</div>

const section = (extra?: React.ReactNode) => (
  <>
    <StatusSection<Row>
      taxonomy={{ id: 'pending', label: 'Pending', tone: 'pending' } as never}
      rows={ROWS} totalRows={1} page={1} perPage={25} prevHref={null} nextHref={null}
      onPerPageChange={() => {}}
      columns={[{ id: 'name', label: 'Name', render: (r) => r.name }]}
      mobileFields={{ primary: (r: Row) => r.name, secondary: () => null } as never}
      getRowId={(r) => r.id} hasFilters={false}
      expandedContent={expandedContent}
      mobileView="table"
    />
    {extra}
  </>
)
const panelOpen = () => screen.queryAllByText('Details for Row One').length > 0
const expand = () => fireEvent.click(screen.getAllByText('Row One')[0])

beforeEach(() => { Element.prototype.scrollIntoView = vi.fn() })
afterEach(() => { cleanup(); vi.clearAllMocks(); window.history.replaceState(null, '', '/') })

describe('StatusSection Escape vs an open Radix dialog', () => {
  it('with no dialog open, Escape collapses the expanded row', () => {
    render(section())
    expand()
    expect(panelOpen()).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(panelOpen()).toBe(false)
  })

  it('with a confirm alertdialog open, Escape leaves the expanded row alone', async () => {
    const { rerender } = render(section())
    expand()
    expect(panelOpen()).toBe(true)
    rerender(section(
      <ConfirmActionDialog open onOpenChange={() => {}} title="Delete?" description="d" confirmLabel="Delete" onConfirm={() => {}} />,
    ))
    await dialog()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(panelOpen()).toBe(true)
  })

  it('an Escape a dialog already consumed (defaultPrevented, dialog gone from the DOM) leaves the row alone', async () => {
    // Real Radix: document capture listener closes the dialog + preventDefault()s, and React
    // flushes the unmount before the window bubble listener runs — so no dialog is queryable.
    render(section())
    expand()
    expect(panelOpen()).toBe(true)
    expect(document.querySelector('[role="alertdialog"], [role="dialog"]')).toBeNull()
    // Stand-in for Radix's DismissableLayer: a document CAPTURE listener consumes the Escape.
    const consume = (e: KeyboardEvent) => e.preventDefault()
    document.addEventListener('keydown', consume, true)
    let notPrevented = true
    try {
      await act(async () => {
        notPrevented = fireEvent.keyDown(document.body, { key: 'Escape' })
      })
    } finally {
      document.removeEventListener('keydown', consume, true)
    }
    expect(notPrevented).toBe(false) // the capture listener really did consume it
    expect(panelOpen()).toBe(true)
  })
})
