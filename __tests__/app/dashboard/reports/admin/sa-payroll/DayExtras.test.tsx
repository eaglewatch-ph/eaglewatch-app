// @vitest-environment jsdom
// DayExtras: the assigned-stores panel (Task 16) and the day's flag panel (Task 15). The A2 print link (Task 18) is tested at the bottom.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const h = vi.hoisted(() => ({
  hasAdmin: true,
  stores: { ok: true, stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }] } as unknown,
  flags: { ok: true, flags: [] } as unknown,
  names: {} as Record<string, string>,
  seen: [] as unknown[][],
  flagReader: [] as unknown[],
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ session: true }) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => h.hasAdmin, createAdminClient: () => ({ admin: true }) }))
vi.mock('@/lib/sa-payroll/assigned-stores', () => ({
  loadAssignedStores: async (...a: unknown[]) => { h.seen.push(a); return h.stores },
}))
vi.mock('@/lib/sa-payroll/day-flags-read', () => ({
  loadOpenFlagsForDmc: async (client: unknown) => { h.flagReader.push(client); return h.flags },
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', () => ({ loadReviewerNames: async () => h.names }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/FlagDayPanel', () => ({
  default: (p: Record<string, unknown>) => <pre data-testid="flag-props">{JSON.stringify(p)}</pre>,
}))

import DayExtras from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/DayExtras'

const BASE = { dmcId: 'dmc-1', saId: 'sa-1', workDate: '2026-11-03', visits: [], canManage: true, pending: true }
const flagProps = () => JSON.parse(screen.getByTestId('flag-props').textContent!)
beforeEach(() => {
  h.hasAdmin = true
  h.stores = { ok: true, stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }] }
  h.flags = { ok: true, flags: [] }
  h.names = {}
  h.seen = []
  h.flagReader = []
})
afterEach(cleanup)

describe('DayExtras', () => {
  it('shows the assigned-stores panel, loading the stores of THIS SA for THIS day', async () => {
    render(await DayExtras(BASE))
    expect(screen.getByText('McDo Alpha')).toBeTruthy()
    expect(screen.getByText('Not visited')).toBeTruthy()
    expect(h.seen).toEqual([[{ admin: true }, 'sa-1', '2026-11-03']])
  })
  it('unreadable stores are stated by the panel', async () => {
    h.stores = { ok: false }
    render(await DayExtras(BASE))
    expect(screen.getByText(/Couldn.t load the assigned stores/)).toBeTruthy()
  })
  it('unreadable visits (null) are stated, never compared as empty', async () => {
    render(await DayExtras({ ...BASE, visits: null }))
    expect(screen.getByText(/Couldn.t load this day.s visits/)).toBeTruthy()
    expect(screen.queryByText('Not visited')).toBeNull()
  })
  it('without the service role the panel says it cannot compare, and reads nothing', async () => {
    h.hasAdmin = false
    render(await DayExtras(BASE))
    expect(screen.getByText(/Couldn.t load the assigned stores/)).toBeTruthy()
    expect(h.seen).toEqual([])
  })
})

describe('DayExtras: flag panel', () => {
  it('shows the flag form for an editor on a pending DMC', async () => {
    render(await DayExtras(BASE))
    expect(screen.getByRole('heading', { name: 'Flag this day' })).toBeTruthy()
    expect(flagProps()).toMatchObject({ dmcId: 'dmc-1', workDate: '2026-11-03', flag: null, canFlag: true, canClear: true })
  })
  it('no flag form when the DMC is not pending (clear stays available) and says why', async () => {
    h.flags = { ok: true, flags: [{ id: 'f1', dmcId: 'dmc-1', workDate: '2026-11-03', note: 'n', flaggedBy: 'u1', flaggedAt: '2026-11-03T01:00:00Z' }] }
    h.names = { u1: 'Ana Reyes' }
    render(await DayExtras({ ...BASE, pending: false }))
    expect(flagProps()).toMatchObject({ canFlag: false, canClear: true, hiddenReason: 'This payroll is no longer pending.', flag: { id: 'f1', note: 'n', flaggedByName: 'Ana Reyes', flaggedAt: '2026-11-03T01:00:00Z' } })
  })
  it('a viewer who cannot manage and there is no flag sees no flag section at all (no heading, no panel, no apology)', async () => {
    const { container } = render(await DayExtras({ ...BASE, canManage: false }))
    expect(screen.queryByRole('heading', { name: 'Flag this day' })).toBeNull()
    expect(screen.queryByTestId('flag-props')).toBeNull()
    expect(container.textContent).not.toMatch(/can.t flag/)
    // the stores panel above is unaffected
    expect(screen.getByText('McDo Alpha')).toBeTruthy()
  })
  it('a viewer who cannot manage still sees an existing flag, read-only (no flag form, no Clear)', async () => {
    h.flags = { ok: true, flags: [{ id: 'f1', dmcId: 'dmc-1', workDate: '2026-11-03', note: 'n', flaggedBy: 'u1', flaggedAt: 't' }] }
    h.names = { u1: 'Ana Reyes' }
    render(await DayExtras({ ...BASE, canManage: false }))
    expect(screen.getByRole('heading', { name: 'Flag this day' })).toBeTruthy()
    expect(flagProps()).toMatchObject({ canFlag: false, canClear: false, flag: { id: 'f1', flaggedByName: 'Ana Reyes' } })
  })
  it('a viewer who cannot manage and the flag list is unreadable sees nothing about flags', async () => {
    h.flags = { ok: false }
    render(await DayExtras({ ...BASE, canManage: false }))
    expect(screen.queryByRole('heading', { name: 'Flag this day' })).toBeNull()
    expect(screen.queryByText(/Couldn.t load the flag/)).toBeNull()
  })
  it('only the flag of THIS day is shown', async () => {
    h.flags = { ok: true, flags: [{ id: 'f9', dmcId: 'dmc-1', workDate: '2026-11-05', note: 'other day', flaggedBy: 'u1', flaggedAt: 't' }] }
    render(await DayExtras(BASE))
    expect(flagProps().flag).toBeNull()
  })
  it('an unnamed flagger falls back to "An admin"', async () => {
    h.flags = { ok: true, flags: [{ id: 'f1', dmcId: 'dmc-1', workDate: '2026-11-03', note: 'n', flaggedBy: 'u1', flaggedAt: 't' }] }
    render(await DayExtras(BASE))
    expect(flagProps().flag.flaggedByName).toBe('An admin')
  })
  it('an unreadable flag list is stated instead of showing an empty form', async () => {
    h.flags = { ok: false }
    render(await DayExtras(BASE))
    expect(screen.queryByTestId('flag-props')).toBeNull()
    expect(screen.getByText(/Couldn.t load the flag for this day/)).toBeTruthy()
  })
  it('without the service role the flags are read through the session client', async () => {
    h.hasAdmin = false
    render(await DayExtras(BASE))
    expect(h.flagReader).toEqual([{ session: true }])
  })
})

describe('DayExtras: A2 print link', () => {
  it('links to the PDF route of THIS DMC and day, in a new tab', async () => {
    render(await DayExtras(BASE))
    const a = screen.getByRole('link', { name: 'Print A2 form' })
    expect(a.getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/dmc-1/day/2026-11-03/print')
    expect(a.getAttribute('target')).toBe('_blank')
    expect(a.getAttribute('rel')).toBe('noreferrer')
  })
  it('is shown to every viewer of the page (the route has the same gate), including one who cannot manage', async () => {
    render(await DayExtras({ ...BASE, canManage: false, pending: false }))
    expect(screen.getByRole('link', { name: 'Print A2 form' })).toBeTruthy()
  })
})
