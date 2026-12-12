/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

type Site = { id: string; name: string; city: string | null; area: string | null; client_name: string | null }
const site = (id: string, over: Partial<Site> = {}): Site =>
  ({ id, name: `Site ${id}`, city: null, area: null, client_name: null, ...over })

const m = vi.hoisted(() => ({ get: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: m.push }), usePathname: () => '/dashboard' }))
vi.mock('../useCommandActions', () => ({ useCommandActions: () => ({}), useCommandAvailable: () => () => true }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(async () => []) }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn(async () => []) }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ getPinnedDetachments: m.get, unpinDetachment: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))

import { Command } from '@/components/ui/command'
import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { CmdKResults } from '../CmdKResults'
import { writeRecent } from '@/lib/cmdk/recents'

const PAGES = [{ href: '/dashboard/admin/clients', label: 'Clients', sectionKey: null }]

let ctx: ReturnType<typeof useCmdK>
function Capture() { ctx = useCmdK(); return null }

function ui(entitySearch = true, input = '') {
  return (
    <CmdKProvider userId="u1" entitySearch={entitySearch} pages={PAGES} commands={[]}>
      <Capture />
      <Command shouldFilter={false}><CmdKResults input={input} commandMode={false} /></Command>
    </CmdKProvider>
  )
}
async function openPalette() {
  await act(async () => { ctx.setOpen(true) })
  await act(async () => { await Promise.resolve() })
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  localStorage.clear()
  m.get.mockReset().mockResolvedValue([])
  m.push.mockReset()
})
afterEach(() => cleanup())

const values = () => Array.from(document.querySelectorAll('[cmdk-item]')).map((e) => e.getAttribute('data-value'))
const pinnedRows = () => Array.from(document.querySelectorAll('[data-pin-id]'))

describe('Pinned group', () => {
  it('shows real names with client · city · area meta, linking to the site', async () => {
    m.get.mockResolvedValue([
      site('d1', { name: 'Harbor Mall', client_name: 'Acme Corp', city: 'Manila', area: 'Ermita' }),
      site('d2', { name: 'Plain Site', city: 'Cebu' }),
      site('d3', { name: 'Bare Site' }),
    ])
    render(ui())
    expect(screen.queryByText('Pinned')).toBeNull() // nothing loaded before opening
    await openPalette()
    expect(screen.getByText('Pinned')).toBeTruthy()
    expect(screen.getByText('Harbor Mall')).toBeTruthy()
    expect(screen.getByText('Acme Corp · Manila · Ermita')).toBeTruthy()
    expect(screen.getByText('Cebu')).toBeTruthy()
    expect(screen.queryByText(/^Detachment /)).toBeNull() // the old id placeholder
    expect(pinnedRows().map((r) => r.getAttribute('data-pin-id'))).toEqual(['d1', 'd2', 'd3'])
    // a site with no meta renders no meta span
    expect(pinnedRows()[2].querySelectorAll('span:not([data-pin-unpin-icon])')).toHaveLength(1)
    fireEvent.click(screen.getByText('Harbor Mall'))
    expect(m.push).toHaveBeenCalledWith('/dashboard/admin/clients/detachments/d1')
  })

  it('picking a pinned row records the canonical site (real name) in Recents', async () => {
    m.get.mockResolvedValue([site('d1', { name: 'Harbor Mall', city: 'Manila' })])
    render(ui())
    await openPalette()
    fireEvent.click(screen.getByText('Harbor Mall'))
    const stored = JSON.parse(localStorage.getItem('cmdk:recents:u1')!)
    expect(stored[0]).toMatchObject({ kind: 'detachment', id: 'd1', label: 'Harbor Mall', meta: 'Manila' })
  })

  it('is hidden for an empty list, a failed load, and non-empty input', async () => {
    render(ui())
    await openPalette()
    expect(screen.queryByText('Pinned')).toBeNull() // empty list
    cleanup()
    m.get.mockRejectedValue(new Error('boom'))
    render(ui())
    await openPalette()
    expect(screen.queryByText('Pinned')).toBeNull()
    expect(screen.getByText('Pages')).toBeTruthy() // the rest of the palette is intact
    expect(screen.getByText('Clients')).toBeTruthy()
    cleanup()
    m.get.mockResolvedValue([site('d1')])
    const r = render(ui(true, ''))
    await openPalette()
    expect(screen.getByText('Pinned')).toBeTruthy()
    r.rerender(ui(true, 'cli'))
    expect(screen.queryByText('Pinned')).toBeNull()
  })

  it('a failed load keeps recents and pages rendering', async () => {
    writeRecent('u1', { kind: 'page', id: '/dashboard/admin/clients', timestamp: 1 })
    m.get.mockRejectedValue(new Error('boom'))
    render(ui())
    await openPalette()
    expect(screen.queryByText('Pinned')).toBeNull()
    expect(screen.getByText('Recent')).toBeTruthy()
    expect(screen.getByText('Pages')).toBeTruthy()
  })

  it('non-admins never see it and never fetch', async () => {
    m.get.mockResolvedValue([site('d1')])
    render(ui(false))
    await openPalette()
    expect(m.get).not.toHaveBeenCalled()
    expect(screen.queryByText('Pinned')).toBeNull()
  })

  it('the same site in Pinned and Recent gets two distinct cmdk values', async () => {
    writeRecent('u1', {
      kind: 'detachment', id: 'd1', label: 'Harbor Mall', href: '/dashboard/admin/clients/detachments/d1', timestamp: 1,
    })
    m.get.mockResolvedValue([site('d1', { name: 'Harbor Mall' })])
    render(ui())
    await openPalette()
    const v = values()
    const harbor = v.filter((x) => x?.includes('d1'))
    expect(harbor).toHaveLength(2)
    expect(new Set(harbor).size).toBe(2)
    expect(harbor).toContain('pinned-d1')
    expect(new Set(v).size).toBe(v.length)
  })
})

describe('"+N more · View all"', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => site(`d${i + 1}`))

  it('is absent at exactly 5 pins', async () => {
    m.get.mockResolvedValue(many(5))
    render(ui())
    await openPalette()
    expect(pinnedRows()).toHaveLength(5)
    expect(screen.queryByText(/more · View all/)).toBeNull()
  })

  it('shows the first 5 plus "+N more" for 8 pins, and links to My Sites', async () => {
    m.get.mockResolvedValue(many(8))
    render(ui())
    await openPalette()
    expect(pinnedRows()).toHaveLength(5)
    expect(screen.queryByText('Site d6')).toBeNull()
    fireEvent.click(screen.getByText('+3 more · View all'))
    expect(m.push).toHaveBeenCalledWith('/dashboard/admin/clients/detachments?my_sites=1')
    // a link, not a site: nothing recorded in Recents
    expect(localStorage.getItem('cmdk:recents:u1')).toBeNull()
  })

  it('is absent with 1 pin', async () => {
    m.get.mockResolvedValue(many(1))
    render(ui())
    await openPalette()
    expect(screen.queryByText(/more · View all/)).toBeNull()
  })
})
