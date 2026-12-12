// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import type { McdoStore } from '../types'

let search = ''
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/stores',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}))
vi.mock('../actions', () => ({ updateMcdoStore: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))

import McdoStoresClient from '../McdoStoresClient'

function store(over: Partial<McdoStore>): McdoStore {
  return {
    id: 'id', store_code: '1', store_name: 'Store', region: null, pc: null, agency: null,
    om_name: null, om_phone: null, om_email: null, oc_name: null, oc_phone: null, oc_email: null,
    rgm_name: null, rgm_contact: null, rgm_email: null, source_quarter: null, manually_edited: false,
    edited_at: null, closed_at: null, detachment_id: null, detachment_name: null, sa_name: null, ...over,
  }
}

const ROWS = [
  store({ id: 'a', store_code: '101', store_name: 'McDo Ayala Triangle', detachment_name: 'MCDO AYALA TRIANGLE DET' }),
  store({ id: 'b', store_code: '202', store_name: 'McDo Glorietta' }),
]

function renderClient() {
  return render(<McdoStoresClient rows={ROWS} canEdit={false} sourceQuarter={null} lastImport={null} />)
}

beforeEach(() => { search = '' })

describe('McdoStoresClient ?status= seeding', () => {
  it('opens on closed stores with ?status=closed, so a closed store found by ?q= is listed (default hides closed ones)', () => {
    const rows = [store({ id: 'c', store_code: '303', store_name: 'McDo Closed One', closed_at: '2026-10-01T00:00:00Z' }), ...ROWS]
    search = 'q=303'
    const { unmount } = render(<McdoStoresClient rows={rows} canEdit={false} sourceQuarter={null} lastImport={null} />)
    expect(screen.queryByText('McDo Closed One')).toBeNull()
    unmount()
    search = 'q=303&status=closed'
    render(<McdoStoresClient rows={rows} canEdit={false} sourceQuarter={null} lastImport={null} />)
    expect(screen.getByText('McDo Closed One')).toBeInTheDocument()
  })
})

describe('McdoStoresClient ?q= seeding', () => {
  it('pre-fills the search box from ?q= and filters the list by it', () => {
    search = 'q=Ayala%20Triangle'
    renderClient()
    expect((screen.getByLabelText('Search stores') as HTMLInputElement).value).toBe('Ayala Triangle')
    expect(screen.queryByText('McDo Glorietta')).toBeNull()
    expect(screen.getAllByText('McDo Ayala Triangle').length).toBeGreaterThan(0)
  })

  it('without ?q= the box is empty and every active store shows', () => {
    renderClient()
    expect((screen.getByLabelText('Search stores') as HTMLInputElement).value).toBe('')
    expect(screen.getAllByText('McDo Glorietta').length).toBeGreaterThan(0)
  })

  it('matches on the linked site (detachment) name, so a palette site link finds its store', () => {
    search = 'q=AYALA%20TRIANGLE%20DET'
    renderClient()
    expect(screen.queryByText('McDo Glorietta')).toBeNull()
    expect(screen.getAllByText('McDo Ayala Triangle').length).toBeGreaterThan(0)
  })

  it('hydration-safe: the server render already carries the ?q= value (same first render on both sides)', () => {
    search = 'q=Glorietta'
    const html = renderToString(<McdoStoresClient rows={ROWS} canEdit={false} sourceQuarter={null} lastImport={null} />)
    expect(html).toContain('value="Glorietta"')
  })

  it("follows a later ?q= change on the same route (palette -> Stores?q=Ayala then Stores?q=Glorietta)", () => {
    search = "q=Ayala%20Triangle"
    const { rerender } = renderClient()
    expect((screen.getByLabelText("Search stores") as HTMLInputElement).value).toBe("Ayala Triangle")
    search = "q=Glorietta"
    rerender(<McdoStoresClient rows={ROWS} canEdit={false} sourceQuarter={null} lastImport={null} />)
    expect((screen.getByLabelText("Search stores") as HTMLInputElement).value).toBe("Glorietta")
    expect(screen.queryByText("McDo Ayala Triangle")).toBeNull()
    expect(screen.getAllByText("McDo Glorietta").length).toBeGreaterThan(0)
  })

  it("keeps what the user typed when a re-render arrives with ?q= unchanged", () => {
    search = "q=Ayala%20Triangle"
    const { rerender } = renderClient()
    fireEvent.change(screen.getByLabelText("Search stores"), { target: { value: "Glorietta" } })
    expect((screen.getByLabelText("Search stores") as HTMLInputElement).value).toBe("Glorietta")
    rerender(<McdoStoresClient rows={ROWS} canEdit={false} sourceQuarter={null} lastImport={null} />)
    expect((screen.getByLabelText("Search stores") as HTMLInputElement).value).toBe("Glorietta")
    expect(screen.queryByText("McDo Ayala Triangle")).toBeNull()
  })
})
