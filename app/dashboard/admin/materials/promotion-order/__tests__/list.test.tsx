// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PromotionListSite } from '@/lib/promotion-order/list-build'
import type { SiteCommander, SiteOrderStatus } from '@/lib/promotion-order/types'
import OrderStatusStrip from '@/components/promotion-order/OrderStatusStrip'
import { OfficerTicks } from '../[orderId]/OfficerTicks'
import DetachmentsTab from '../_list/DetachmentsTab'
import { filterSites, groupByCommander, orderCount, NO_COMMANDER, type ListFilters } from '../_list/view'

const mocks = vi.hoisted(() => ({ list: vi.fn(), strip: vi.fn(), signatures: vi.fn() }))
vi.mock('@/lib/promotion-order/list', () => ({ loadPromotionList: mocks.list }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('../_list/load-strip', () => ({ loadOrderStrip: mocks.strip }))
vi.mock('../actions', () => ({ waivePromotionChange: vi.fn(), savePromotionSignatures: mocks.signatures }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

afterEach(cleanup)

const status = (over: Partial<SiteOrderStatus> = {}): SiteOrderStatus => ({
  status: 'none', newest: null, countsToday: null, changes: [], notes: [], fingerprint: null, waived: false, notChecked: false,
  signedCount: 0, signatureCount: 0, waitingDays: null, ...over,
})
const site = (id: string, commander: SiteCommander, over: Partial<PromotionListSite> = {}): PromotionListSite => ({
  id, name: `Site ${id}`, location: 'Sample City', clientName: 'Sample Realty', area: 'NCR', mainId: null, people: [], commander,
  onMainOrder: false, status: status(), readiness: [], sharedWith: [], ...over,
})
const one = (employeeId: string, name: string): SiteCommander => ({ kind: 'one', employeeId, name })
const ALL: ListFilters = { find: '', status: null, client: '', area: '', commander: '' }

describe('the detachment list', () => {
  const two: SiteCommander = { kind: 'several', employeeId: 'c1', name: 'Reyes, Ana', all: [{ employeeId: 'c1', name: 'Reyes, Ana' }, { employeeId: 'c9', name: 'Uy, Bo' }] }
  const sites = [
    site('d', { kind: 'none' }),
    site('c', one('c2', 'Dizon, Leo')),
    site('b', one('c1', 'Reyes, Ana'), { mainId: 'a', onMainOrder: true }),
    site('a', two),
  ]

  it('two commanders group under the first, a sub sits under its main\'s, no commander comes last', () => {
    expect(groupByCommander(sites).map((g) => [g.name, g.sites.map((s) => s.id)])).toEqual([
      ['Dizon, Leo', ['c']],
      ['Reyes, Ana', ['a', 'b']],
      [null, ['d']],
    ])
  })

  it('filters by commander, status box and search', () => {
    expect(filterSites(sites, { ...ALL, commander: 'c1' }).map((s) => s.id)).toEqual(['b', 'a'])
    expect(filterSites(sites, { ...ALL, commander: NO_COMMANDER }).map((s) => s.id)).toEqual(['d'])
    expect(filterSites(sites, { ...ALL, find: 'dizon' }).map((s) => s.id)).toEqual(['c'])
    expect(filterSites(sites, { ...ALL, status: 'signed' })).toEqual([])
  })

  it('sites on one newest order count as one order', () => {
    const newest = { id: 'o1', number: 'PO-2026-0001', kind: 'app' as const, orderDate: '2026-10-05', state: 'signed' as const }
    const shared = ['a', 'b'].map((id) => site(id, one('c1', 'Reyes, Ana'), { status: status({ status: 'signed', newest }) }))
    expect(orderCount([...shared, site('c', one('c2', 'Dizon, Leo'))])).toBe(2)
  })

  it('a read that does not answer shows a retry text, not a list without commanders', async () => {
    mocks.list.mockRejectedValue(new Error('no answer'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await DetachmentsTab({ today: '2026-12-30', canEdit: true, showSignatories: false, canFillDates: false }))
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the promotion orders")
    expect(screen.queryByText(/No commander/)).toBeNull()
  })
})

describe('the strip on the Supervisors tab', () => {
  it('shows the order in force while a new one waits', async () => {
    mocks.strip.mockResolvedValue({
      status: status({
        status: 'waiting', signedCount: 2, signatureCount: 5,
        newest: { id: 'o2', number: 'PO-2026-0021', kind: 'app', orderDate: '2026-12-12', state: 'waiting' },
        countsToday: { id: 'o1', number: 'PO-2026-0006', kind: 'app', orderDate: '2026-02-02', state: 'signed' },
      }),
      printId: 'o2', canOpen: false, canEdit: false,
    })
    render(<OrderStatusStrip detachmentId="a" renderKey="1" />)
    expect((await screen.findByText(/Counts today:/)).textContent).toContain('PO-2026-0006')
    expect(screen.getByText(/Newest:/).textContent).toContain('PO-2026-0021')
    // without Materials view there is the PDF link and nothing that leads to a page under Materials
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['Print order'])
  })

  it('says the signed copy is missing when every officer is ticked and the order still waits', async () => {
    mocks.strip.mockResolvedValue({
      status: status({
        status: 'waiting', signedCount: 5, signatureCount: 5,
        newest: { id: 'o2', number: 'PO-2026-0021', kind: 'app', orderDate: '2026-12-12', state: 'waiting' },
      }),
      printId: 'o2', canOpen: true, canEdit: true,
    })
    render(<OrderStatusStrip detachmentId="a" renderKey="1" />)
    expect((await screen.findByText(/Newest:/)).textContent).toContain('5 of 5 signed, signed copy still to upload')
  })
})

describe('the officer lines of one order', () => {
  // Saved over a page read again, the older edit would replace the date another administrator saved in the meantime.
  it('does not send the edit of a line that someone else changed meanwhile', async () => {
    mocks.signatures.mockResolvedValue({ ok: true, data: { state: 'waiting', version: 3 } })
    const slot = (slotNo: number, signedOn: string | null) => ({ slotNo, roleLabel: `Officer ${slotNo}`, name: 'Sample', title: null, signedOn })
    const ticks = (version: number, first: string) => (
      <OfficerTicks orderId="o1" version={version} today="2026-12-30" canEdit slots={[slot(1, first), slot(2, null)]} />
    )
    const date = () => screen.getByLabelText<HTMLInputElement>('Date signed, Officer 1, Sample')
    const page = render(ticks(1, '2026-12-20'))
    fireEvent.change(date(), { target: { value: '2026-12-21' } })
    fireEvent.click(screen.getByLabelText('Signed, Officer 2, Sample'))
    page.rerender(ticks(2, '2026-12-22'))

    expect(date().value).toBe('2026-12-22')
    expect(screen.getByRole('alert').textContent).toContain('Changed by someone else')
    fireEvent.click(screen.getByRole('button', { name: 'Save signatures' }))
    await waitFor(() => expect(mocks.signatures).toHaveBeenCalledWith({ orderId: 'o1', version: 2, slots: [{ slotNo: 2, signedOn: '2026-12-30' }] }))
  })

  const oneLine = (version: number, signedOn: string | null) => (
    <OfficerTicks orderId="o1" version={version} today="2026-12-30" canEdit
      slots={[{ slotNo: 1, roleLabel: 'Officer 1', name: 'Sample', title: null, signedOn }]} />
  )
  const tick = () => screen.getByLabelText<HTMLInputElement>('Signed, Officer 1, Sample')

  // The edit after it would be dropped, with a warning that someone else changed the line.
  it('takes the next edit of a line that someone else saved as the pending edit', async () => {
    mocks.signatures.mockResolvedValue({ ok: true, data: { state: 'waiting', version: 3 } })
    const date = () => screen.getByLabelText<HTMLInputElement>('Date signed, Officer 1, Sample')
    const page = render(oneLine(1, null))
    fireEvent.click(tick())
    fireEvent.change(date(), { target: { value: '2026-12-21' } })
    page.rerender(oneLine(2, '2026-12-21'))

    fireEvent.change(date(), { target: { value: '2026-12-22' } })
    expect(date().value).toBe('2026-12-22')
    fireEvent.click(tick())
    expect(tick().checked).toBe(false)
    expect(screen.queryByText(/Changed by someone else/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save signatures' }))
    await waitFor(() => expect(mocks.signatures).toHaveBeenLastCalledWith({ orderId: 'o1', version: 2, slots: [{ slotNo: 1, signedOn: null }] }))
  })

  // The dropped date would be live again once the line is back where its edit began, and Save would send it too.
  it('keeps an overtaken edit dropped when the line goes back to where the edit began', async () => {
    mocks.signatures.mockResolvedValue({ ok: true, data: { state: 'waiting', version: 4 } })
    const lines = (version: number, first: string | null) => (
      <OfficerTicks orderId="o1" version={version} today="2026-12-30" canEdit
        slots={[first, null].map((signedOn, i) => ({ slotNo: i + 1, roleLabel: `Officer ${i + 1}`, name: 'Sample', title: null, signedOn }))} />
    )
    const page = render(lines(1, null))
    fireEvent.click(tick())
    page.rerender(lines(2, '2026-12-21'))
    expect(screen.getByRole('alert').textContent).toContain('Changed by someone else')
    page.rerender(lines(3, null))

    expect(tick().checked).toBe(false)
    expect(screen.getByRole('alert').textContent).toContain('Changed by someone else')
    fireEvent.click(screen.getByLabelText('Signed, Officer 2, Sample'))
    fireEvent.click(screen.getByRole('button', { name: 'Save signatures' }))
    await waitFor(() => expect(mocks.signatures).toHaveBeenLastCalledWith({ orderId: 'o1', version: 3, slots: [{ slotNo: 2, signedOn: '2026-12-30' }] }))
    await waitFor(() => expect(screen.queryByText(/Changed by someone else/)).toBeNull())
  })

  // A date another administrator took off again would come back as a pending edit and be saved.
  it('does not bring back an edit the line already held', () => {
    const page = render(oneLine(1, null))
    fireEvent.click(tick())
    page.rerender(oneLine(2, '2026-12-30'))
    page.rerender(oneLine(3, null))
    expect(tick().checked).toBe(false)
  })
})
