import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import MissingByDetachmentTable from './MissingByDetachmentTable'

const BASE = '/dashboard/admin/deployment/expiring-files'
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const packs = vi.hoisted(() => ({ list: [] as Array<{ href: string; label: string; kind?: string }> }))
vi.mock('../ChasePackButton', () => ({
  default: (p: { href: string; label: string; kind?: string }) => { packs.list.push(p); return <button type="button">{p.label}</button> },
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))

const ROWS = [
  { detachmentId: ID(1), detachmentName: 'Alpha', guards: 5, missing: 9, perType: { t1: 9 } },
  { detachmentId: ID(2), detachmentName: 'Bravo', guards: 3, missing: 4, perType: { t1: 4 } },
  { detachmentId: null, detachmentName: 'Unassigned', guards: 2, missing: 2, perType: { t1: 2 } },
] as never

beforeEach(() => { packs.list.length = 0; push.mockReset() })

describe('Missing docs by detachment: download + multi-select (same components as the Overview table)', () => {
  it('each detachment row has a PDF / Excel Download menu and opening it does not navigate; Unassigned has none', async () => {
    const user = userEvent.setup()
    render(<MissingByDetachmentTable rows={ROWS} typeLabels={{ t1: 'NBI' }} />)
    expect(screen.queryByRole('button', { name: /Download the chase list for Unassigned/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Download the chase list for Bravo' }))
    expect(await screen.findByRole('menuitem', { name: 'PDF' })).toHaveAttribute('href', `${BASE}/detachment/${ID(2)}/pdf`)
    expect(screen.getByRole('menuitem', { name: 'Excel' })).toHaveAttribute('href', `${BASE}/detachment/${ID(2)}/xlsx`)
    expect(push).not.toHaveBeenCalled()
  })

  it('ticking never navigates; select all skips the Unassigned bucket; the bar builds the det= pack links', () => {
    render(<MissingByDetachmentTable rows={ROWS} typeLabels={{ t1: 'NBI' }} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Alpha' }))
    expect(push).not.toHaveBeenCalled()
    expect(within(screen.getByRole('region', { name: 'Selected detachments' })).getByRole('status')).toHaveTextContent('1 selected')
    fireEvent.click(screen.getByRole('checkbox', { name: /Select all 2 detachments/ }))
    expect(packs.list.filter((p) => p.label === 'PDF — page per store').at(-1)?.href).toBe(`${BASE}/print-pack/pdf?det=${ID(1)},${ID(2)}`)
    expect(packs.list.filter((p) => p.label === 'PDF — one list').at(-1)?.href).toBe(`${BASE}/print-pack/pdf?det=${ID(1)},${ID(2)}&layout=list`)
    expect(packs.list.filter((p) => p.label === 'Excel').at(-1)).toMatchObject({ kind: 'xlsx', href: `${BASE}/print-pack/xlsx?det=${ID(1)},${ID(2)}` })
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByRole('region', { name: 'Selected detachments' })).toBeNull()
  })

  it('has the Excel twin of the all-detachments print pack', () => {
    render(<MissingByDetachmentTable rows={ROWS} typeLabels={{ t1: 'NBI' }} />)
    expect(packs.list.find((p) => p.label === 'Excel pack (all detachments)')).toMatchObject({ kind: 'xlsx', href: `${BASE}/print-pack/xlsx` })
  })
})

describe('Missing docs by detachment: one column per document, sortable, paged', () => {
  const PER_TYPE = [
    { detachmentId: ID(1), detachmentName: 'Alpha', guards: 5, missing: 9, perType: { t1: 9 } },
    { detachmentId: ID(2), detachmentName: 'Bravo', guards: 3, missing: 11, perType: { t1: 4, t2: 7 } },
    { detachmentId: null, detachmentName: 'Unassigned', guards: 2, missing: 3, perType: { t1: 2, t2: 1 } },
  ] as never
  const names = () => screen.getAllByRole('row').slice(1).map((r) => within(r).queryByRole('link')?.textContent ?? (r.textContent ?? '').match(/Unassigned/)?.[0])

  it('shows a column per document with its own count, so a clearance gap is visible per detachment (not only a joined "Breakdown" text)', () => {
    render(<MissingByDetachmentTable rows={PER_TYPE} typeLabels={{ t1: 'NBI', t2: 'Barangay' }} />)
    const bravo = screen.getByRole('link', { name: 'Bravo' }).closest('tr') as HTMLElement
    const head = screen.getAllByRole('columnheader').map((h) => h.textContent?.trim())
    expect(head).toEqual(expect.arrayContaining(['NBI', 'Barangay', 'Actions']))
    const cells = within(bravo).getAllByRole('cell').map((c) => c.textContent)
    expect(cells).toEqual(expect.arrayContaining(['4', '7']))
    // Alpha has no Barangay gap: a 0 under that column, not an absent cell.
    const alpha = screen.getByRole('link', { name: 'Alpha' }).closest('tr') as HTMLElement
    expect(within(alpha).getAllByRole('cell')).toHaveLength(within(bravo).getAllByRole('cell').length)
  })

  it('sorts by a document column, largest gap first on the first click, and a second click reverses it', () => {
    render(<MissingByDetachmentTable rows={PER_TYPE} typeLabels={{ t1: 'NBI', t2: 'Barangay' }} />)
    expect(names()).toEqual(['Alpha', 'Bravo', 'Unassigned'])
    fireEvent.click(screen.getByRole('button', { name: 'Barangay' }))
    expect(names()).toEqual(['Bravo', 'Unassigned', 'Alpha'])
    expect(screen.getByRole('columnheader', { name: /Barangay/ })).toHaveAttribute('aria-sort', 'descending')
    fireEvent.click(screen.getByRole('button', { name: 'Barangay' }))
    expect(names()).toEqual(['Alpha', 'Unassigned', 'Bravo'])
  })

  it('pages with the shared pager (page size select), not a fixed 25', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ detachmentId: ID(100 + i), detachmentName: `Det ${String(i).padStart(2, '0')}`, guards: 1, missing: 40 - i, perType: { t1: 40 - i } })) as never
    render(<MissingByDetachmentTable rows={many} typeLabels={{ t1: 'NBI' }} />)
    expect(screen.getAllByRole('row').length - 1).toBe(15)
    fireEvent.change(screen.getByLabelText('Per page'), { target: { value: '25' } })
    expect(screen.getAllByRole('row').length - 1).toBe(25)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(screen.getByRole('link', { name: 'Det 25' })).toBeTruthy()
  })
})
