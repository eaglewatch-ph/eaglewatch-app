import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import type { SheetCheckItem } from '@/lib/doc201/sheet-checks-actions'

const m = vi.hoisted(() => ({ accept: vi.fn(), keep: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: m.toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/doc201/sheet-checks-actions', () => ({ acceptSheetDate: (...a: unknown[]) => m.accept(...a), keepAppDate: (...a: unknown[]) => m.keep(...a) }))

import SheetChecksPanel from '../SheetChecksPanel'

const item = (over: Partial<SheetCheckItem>): SheetCheckItem => ({
  id: 1, guardName: 'Guard One', guardCode: 'G1', docLabel: 'NBI', reason: 'expiry_differs', sheetExpiry: '2027-03-01',
  appExpiry: '2027-01-10', generation: 'gen-1', waitingForHr: false, fromApprovedRenewal: true, ...over,
})

afterEach(cleanup)

describe('SheetChecksPanel', () => {
  it('offers the sheet date only for a date disagreement, and writes it only after a confirm that names the approved renewal', async () => {
    m.accept.mockResolvedValue({ ok: true, data: null })
    render(<SheetChecksPanel canEdit items={[item({}), item({ id: 2, reason: 'name_differs', generation: null, fromApprovedRenewal: false })]} />)
    // jsdom renders both layouts (phone card and table), so one line's button appears twice.
    const sheetButtons = screen.getAllByRole('button', { name: 'Sheet is right' })
    expect(sheetButtons).toHaveLength(2)
    fireEvent.click(sheetButtons[0])
    expect((await dialog()).textContent).toContain('came from an approved renewal')
    expect(m.accept).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Use sheet date'))
    await waitFor(() => expect(m.accept).toHaveBeenCalledWith({ checkId: 1, generation: 'gen-1', sheetExpiry: '2027-03-01' }))
  })

  it('"App is right" sends the two dates on the line the person read', async () => {
    m.keep.mockResolvedValue({ ok: true, data: null })
    render(<SheetChecksPanel canEdit items={[item({ fromApprovedRenewal: false })]} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'App is right' })[0])
    fireEvent.click(await dialogBtn('Keep the app'))
    await waitFor(() => expect(m.keep).toHaveBeenCalledWith({ checkId: 1, sheetExpiry: '2027-03-01', appExpiry: '2027-01-10' }))
  })

  it('shows the page that is now the last when settling lines empties the one being read', () => {
    const many = Array.from({ length: 16 }, (_, i) => item({ id: i + 1, guardName: `Guard ${i + 1}` }))
    const { rerender } = render(<SheetChecksPanel canEdit items={many} />)
    expect(screen.queryAllByText('Guard 16')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }))
    expect(screen.queryAllByText('Guard 16').length).toBeGreaterThan(0)
    rerender(<SheetChecksPanel canEdit items={many.slice(0, 15)} />)
    expect(screen.queryAllByText('Guard 15').length).toBeGreaterThan(0)
  })
})
