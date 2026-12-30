import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import type { ComponentProps, ReactElement } from 'react'

// A store closed while a guard is on duty there: the guard must still be able to pick it for the End of that duty (it is not in the
// active list), and for nothing else. These run the REAL DetachmentPicker, which is what decides whether the guard can see the store.
let online = true
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => online, useOnlineStatus: () => online }))
vi.mock('@/lib/offline/idb', () => ({ idbGetAll: vi.fn(async () => [{ id: 'B', name: 'Store B', city: null, area: null }]) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({ deleteGuardSoundoff: vi.fn(), submitGuardSoundoff: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/offline/identity', () => ({ getAdmittedIdentity: vi.fn().mockResolvedValue(null), readPrescribedMap: () => null }))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }) }))
vi.mock('@/lib/forms/use-controlled-draft', () => ({ useControlledDraft: () => ({ restored: null, restoredAt: null, clear: vi.fn() }) }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))

// The page's own reads (the second describe).
let openStart: { id: string; submitted_at: string; detachment_id: string }[] = []
let storeRead: { data: unknown; error: unknown } = { data: null, error: null }
const chainOf = (result: unknown, single: unknown = result): unknown => {
  const chain: unknown = new Proxy({}, {
    get: (_, prop) => {
      if (prop === 'then') return (res: (v: unknown) => unknown) => res(result)
      if (prop === 'maybeSingle') return async () => single
      return () => chain
    },
  })
  return chain
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => table === 'employees'
      ? chainOf({ data: [{ id: 'g1', detachment_id: 'A', user_id: 'u1', employee_type: 'guard' }] })
      : table === 'detachments'
        ? chainOf({ data: [{ id: 'B', name: 'Store B', status: 'operational' }] }, storeRead)
        : chainOf({ data: [] }),
    rpc: async () => ({ data: openStart, error: null }),
  }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-06T09:00:00Z'), getRequestTodayPHT: () => '2026-10-06' }))
vi.mock('@/lib/soundoff/prescribed-matrix-cache', () => ({
  getPrescribedHoursMatrix: async () => [],
  getStorePrescribedHours: async () => ({ prescribed_ds: 8, prescribed_ns: null }),
}))
vi.mock('@/components/offline/ShellOwnerGate', () => ({ default: () => null }))

import NewGuardSoundoffForm from '../NewGuardSoundoffForm'
import NewGuardSoundoffPage from '../page'

const storeA = { id: 'A', name: 'Store A', city: null, area: null, prescribed_ds: 8, isHome: true }
const storeB = { id: 'B', name: 'Store B', city: null, area: null }
const ui = (props: Partial<ComponentProps<typeof NewGuardSoundoffForm>> = {}) => (
  <NewGuardSoundoffForm
    action={vi.fn()}
    openStartTime="2026-10-06T00:00:00Z"
    openStartId="s1"
    staleStartLabel={null}
    detachments={[storeB]}
    defaultDetachmentId="B"
    terminatedHomeName="Store A"
    closedOpenStore={storeA}
    userId="u1"
    nowMs={Date.parse('2026-10-06T09:00:00Z')}
    {...props}
  />
)
const picked = (c: HTMLElement) => c.querySelector<HTMLInputElement>('input[name="detachment_id"]')!.value
const storeARadio = () => screen.queryByRole('radio', { name: /Store A/ })
// the store's name sits in its own span, so match the paragraph's whole text
const note = () => screen.queryByText((_, el) => el?.tagName === 'P' && el.textContent === 'Store A is now closed. You can still end the duty you started there.')
const BANNER = /Your detachment has been terminated/
// one post each, on opposite shifts: the default store by day, the closed one by night
const dayOnlyB = { ...storeB, duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }
const nightOnlyA = { ...storeA, duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }
const shiftRadio = (name: 'Day' | 'Night') => screen.getByRole('radio', { name: new RegExp(`${name} Shift`) })

beforeEach(() => { online = true; openStart = []; storeRead = { data: null, error: null } })
afterEach(cleanup)

describe('NewGuardSoundoffForm: ending a duty at a store that has since closed', () => {
  it('offers and preselects the closed store for End of Duty only, and drops it again for Start and Day-Off', async () => {
    const { container } = render(ui())
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    expect(storeARadio()).toBeNull()
    expect(picked(container)).toBe('B')
    expect(note()).toBeNull()

    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(storeARadio()).toBeChecked())
    expect(picked(container)).toBe('A')
    expect(note()).toBeInTheDocument()
    // the banner says no sound-off can be filed there: not on the End that can
    expect(screen.queryByText(BANNER)).toBeNull()

    for (const other of ['Start of Duty', 'Day-Off']) {
      fireEvent.click(screen.getByLabelText('End of Duty'))
      fireEvent.click(screen.getByLabelText(other))
      await waitFor(() => expect(picked(container)).toBe('B'))
      expect(storeARadio()).toBeNull()
      expect(screen.getByText(BANNER)).toBeInTheDocument()
    }
  })

  // The action and the database judge the End on this store's prescribed hours: without them here the form never asks the reason
  // and the End is refused ("reopen the form") every time.
  it('asks for the extension reason from the closed store\'s prescribed hours', async () => {
    const { container } = render(ui())
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.click(screen.getByLabelText(/Day Shift/))
    fireEvent.change(container.querySelector('input[name="hours_rendered"]')!, { target: { value: '9' } })
    await waitFor(() => expect(container.querySelector('textarea[name="extension_reason"]')).not.toBeNull())
  })

  it('keeps the closed store listed when the signal drops and the picker falls back to its cached stores', async () => {
    const view = render(ui())
    fireEvent.click(screen.getByLabelText('End of Duty'))
    online = false
    view.rerender(ui())
    await waitFor(() => expect(screen.getByRole('radio', { name: /Store B/ })).toBeInTheDocument())
    expect(storeARadio()).toBeChecked()
  })

  // The End is filed with this shift: the default store's would set the wrong prescribed hours and overwrite the DTR cell's shift.
  it('defaults the shift from the store the End is for, never from the store that was picked before', async () => {
    render(ui({ detachments: [dayOnlyB], closedOpenStore: nightOnlyA }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(shiftRadio('Night')).toBeChecked())

    // and in both directions when a default is already filled in
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    await waitFor(() => expect(shiftRadio('Day')).toBeChecked())
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(shiftRadio('Night')).toBeChecked())
  })

  it('keeps a shift the guard picked when the form moves to the closed store', async () => {
    const { container } = render(ui({ detachments: [storeB], closedOpenStore: nightOnlyA }))
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    fireEvent.click(shiftRadio('Day'))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(picked(container)).toBe('A'))
    expect(shiftRadio('Day')).toBeChecked()
  })

  // A cold-opened offline shell's open Start is an old cache: forcing its store onto a later duty's End gets that End refused on replay.
  it('lists the closed store on a cold-opened offline shell without picking it or saying it is closed', async () => {
    online = false
    const { container } = render(ui())
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(screen.getByRole('radio', { name: /Store B/ })).toBeInTheDocument())
    expect(storeARadio()).not.toBeNull()
    expect(picked(container)).toBe('B')
    expect(note()).toBeNull()

    fireEvent.click(storeARadio()!)
    expect(picked(container)).toBe('A')
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    await waitFor(() => expect(picked(container)).toBe('B'))
  })

  // Picking the store by hand is the way to it on a cold-opened shell: the previous store's default shift must not be filed there.
  it('moves a default shift with a store picked by hand, and keeps a shift the guard picked', async () => {
    online = false
    const { container } = render(ui({ detachments: [dayOnlyB], closedOpenStore: nightOnlyA }))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    await waitFor(() => expect(shiftRadio('Day')).toBeChecked())
    fireEvent.click(storeARadio()!)
    expect(picked(container)).toBe('A')
    await waitFor(() => expect(shiftRadio('Night')).toBeChecked())

    fireEvent.click(shiftRadio('Day'))
    fireEvent.click(screen.getByRole('radio', { name: /Store B/ }))
    fireEvent.click(storeARadio()!)
    expect(picked(container)).toBe('A')
    expect(shiftRadio('Day')).toBeChecked()
  })

  it('asks for a reload on End of Duty when the store of the open Start could not be loaded', () => {
    render(ui({ closedOpenStore: null, openStoreUnreadable: true }))
    const retry = () => screen.queryByText(/could not load the store you started at/i)
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    expect(retry()).toBeNull()
    fireEvent.click(screen.getByLabelText('End of Duty'))
    expect(retry()).toBeInTheDocument()
  })
})

describe('new sound-off page: the open Start\'s store', () => {
  type Passed = { closedOpenStore?: { id: string; prescribed_ds: number | null } | null; openStoreUnreadable?: boolean }
  const passed = async () => {
    const find = (node: unknown): Passed | null => {
      if (!node || typeof node !== 'object') return null
      if (Array.isArray(node)) return node.map(find).find(Boolean) ?? null
      const el = node as ReactElement<{ children?: unknown }>
      return el.type === NewGuardSoundoffForm ? (el.props as Passed) : find(el.props?.children)
    }
    return find(await NewGuardSoundoffPage())!
  }
  const start = (detachment_id: string) => [{ id: 's1', submitted_at: '2026-10-06T00:00:00Z', detachment_id }]

  it('hands the form a closed store with its own prescribed hours, which the active-store matrix leaves out', async () => {
    openStart = start('A')
    storeRead = { data: { id: 'A', name: 'Store A', status: 'terminated' }, error: null }
    expect((await passed()).closedOpenStore).toMatchObject({ id: 'A', prescribed_ds: 8, isHome: true })
  })

  it('hands over nothing for a store still in the list', async () => {
    openStart = start('B')
    expect(await passed()).toMatchObject({ closedOpenStore: null, openStoreUnreadable: false })
  })

  it('says so when the store cannot be read (the page still renders)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    openStart = start('A')
    storeRead = { data: null, error: { message: 'boom' } }
    expect(await passed()).toMatchObject({ closedOpenStore: null, openStoreUnreadable: true })
    log.mockRestore()
  })
})
