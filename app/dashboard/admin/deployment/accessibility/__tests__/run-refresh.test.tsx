import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { ADDRESS_FIX_TAXONOMY, TRAVEL_TAXONOMY } from '@/lib/accessibility/config'
import { travelRow } from './travel-fixtures'

// The travel actions no longer revalidatePath (their own response would carry a
// full re-render on top of the client's), so both tab clients' run() helper
// must repaint after EVERY settled attempt: ok, {ok:false} (a failed lookup
// still records its precision/attempt), and a rejected promise. One render per
// click.

const refresh = vi.fn()
const push = vi.fn()
const geocodeTravelRow = vi.fn()
const geocodeUngraded = vi.fn()
const acceptComputedGrade = vi.fn()
const dismissAddressFix = vi.fn()
const undismissAddressFix = vi.fn()
const toastError = vi.fn()
const toastSuccess = vi.fn()
let searchString = 'tab=travel'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push, replace: push }),
  usePathname: () => '/dashboard/admin/deployment/accessibility',
  useSearchParams: () => new URLSearchParams(searchString),
}))
vi.mock('sonner', () => ({
  toast: { error: (...a: unknown[]) => toastError(...a), success: (...a: unknown[]) => toastSuccess(...a), dismiss: vi.fn() },
}))
// The real useSafeRefresh, except that a test may take over the call (`safeRefreshOverride`) to hold back the `onRefreshed` callback the client hands it.
let safeRefreshOverride: ((opts: { onRefreshed?: () => void; startTransition?: unknown }) => Promise<'refreshed'>) | null = null
vi.mock('@/lib/ui/safe-refresh', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/ui/safe-refresh')>()
  return {
    ...actual,
    useSafeRefresh: () => {
      const real = actual.useSafeRefresh()
      return (opts?: Parameters<typeof real>[0]) => (safeRefreshOverride ? safeRefreshOverride(opts ?? {}) : real(opts))
    },
  }
})
vi.mock('../travel-actions', () => ({
  acceptComputedGrade: (...a: unknown[]) => acceptComputedGrade(...a),
  askToReconfirm: vi.fn(),
  geocodeTravelRow: (...a: unknown[]) => geocodeTravelRow(...a),
  geocodeUngraded: (...a: unknown[]) => geocodeUngraded(...a),
  recomputeTravelRoute: vi.fn(),
  dismissAddressFix: (...a: unknown[]) => dismissAddressFix(...a),
  undismissAddressFix: (...a: unknown[]) => undismissAddressFix(...a),
}))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))
vi.mock('../TravelStatsBlock', () => ({ default: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
import TravelTabClient from '../TravelTabClient'
import AddressFixTabClient from '../AddressFixTabClient'

// Only the fields the row actions read. No home location: the row's main action is Find on map.
const ROW = travelRow({ id: 'e1', guardName: 'Juan Cruz', guardCode: 'G-1', addressFixCategory: 'never_geocoded', status: 'ungraded' })
const ROW_B = travelRow({ id: 'e2', guardName: 'Maria Reyes', guardCode: 'G-2', addressFixCategory: 'never_geocoded', status: 'ungraded' })
const SECTIONS = [{ rows: [ROW], totalRows: 1 }]
const TWO_SECTIONS = [{ rows: [ROW, ROW_B], totalRows: 2 }]
type Sections = typeof SECTIONS

function renderTravel(sections: Sections = SECTIONS, canEdit = true) {
  const sectionProps = sections.map((s) => ({ ...s, taxonomy: TRAVEL_TAXONOMY[2], page: 1, perPage: 25, prevHref: null, nextHref: null }))
  render(
    <TravelTabClient
      {...({
        sections: sectionProps,
        stats: { ungradedCount: 1, addressFixCounts: {} },
        canEdit, canViewEmployees: true, q: '', activeGrade: null, activeDetachment: null, activeDetachmentName: null,
        activeEmpStatus: null, grandTotal: sections[0].totalRows, allVisibleRows: sections[0].rows, trend: {}, sortRaw: null,
        atSiteSince: {}, today: '2026-10-02',
      } as unknown as Parameters<typeof TravelTabClient>[0])}
    />,
  )
}

function renderAddressFix(sections: Sections = SECTIONS) {
  render(
    <AddressFixTabClient
      {...({
        sections: sections.map((s) => ({ ...s, taxonomy: ADDRESS_FIX_TAXONOMY[0], page: 1, perPage: 25, prevHref: null, nextHref: null })),
        counts: { never_geocoded: 1 }, routableToday: 0, canEdit: true, canViewEmployees: true, q: '',
        activeDetachment: null, activeDetachmentName: null, grandTotal: sections[0].totalRows, sortRaw: null,
      } as unknown as Parameters<typeof AddressFixTabClient>[0])}
    />,
  )
}

/** One client under test: both lists share the row runner, and a row with no home location has Find on map as its main action. */
type Client = { name: string; mount: (sections?: Sections) => void }
const tableRow = (guard: string) => within(screen.getAllByRole('row').find((tr) => within(tr).queryByRole('link', { name: guard })) as HTMLElement)
const CLIENTS: Client[] = [{ name: 'TravelTabClient', mount: renderTravel }, { name: 'AddressFixTabClient', mount: renderAddressFix }]
// The row's Find on map button (its name stays put while it says "Finding…"), and every button that runs an action (the Details toggle does not).
const guardOf = (id: string) => (id === 'e1' ? 'Juan Cruz' : 'Maria Reyes')
const findBtn = (id: string) => tableRow(guardOf(id)).getByRole('button', { name: `Find on map for ${guardOf(id)}` })
const actionButtons = (id: string) => tableRow(guardOf(id)).getAllByRole('button').filter((b: HTMLElement) => !/details for/i.test(b.getAttribute('aria-label') ?? ''))

for (const c of CLIENTS) {
  describe(`${c.name} run() repaints after every settled attempt`, () => {
    let ping: ReturnType<typeof stubPing>
    beforeEach(() => {
      cleanup()
      __resetUrlParamsOptimistic()
      ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
      refresh.mockReset(); push.mockReset(); geocodeTravelRow.mockReset(); geocodeUngraded.mockReset()
      toastError.mockReset(); toastSuccess.mockReset()
    })
    afterEach(() => { cleanup(); resetSafeRefresh() })

    async function clickFind() {
      c.mount()
      fireEvent.click(findBtn('e1'))
      // Wait for the busy mark to clear: the button is enabled again.
      await waitFor(() => expect(findBtn('e1')).toBeEnabled())
    }

    it('ok → success toast and one refresh', async () => {
      geocodeTravelRow.mockResolvedValue({ ok: true, message: 'Home address found on the map.' })
      await clickFind()
      expect(toastSuccess).toHaveBeenCalledWith('Home address found on the map.')
      expect(toastError).not.toHaveBeenCalled()
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('{ ok:false, error } (a failed lookup still wrote) → error toast AND one refresh', async () => {
      geocodeTravelRow.mockResolvedValue({ ok: false, error: 'No match' })
      await clickFind()
      expect(toastError).toHaveBeenCalledWith('No match')
      expect(toastSuccess).not.toHaveBeenCalled()
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('rejects (network drop / deploy) → error toast AND one refresh', async () => {
      geocodeTravelRow.mockRejectedValue(new Error('network'))
      await clickFind()
      expect(toastError).toHaveBeenCalledWith('Update failed — check your connection and try again.')
      expect(toastSuccess).not.toHaveBeenCalled()
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    })

    it('rejects with the server unreachable → no refresh, the connection toast is shown, the failure text stays', async () => {
      ping.setReachable(false)
      geocodeTravelRow.mockRejectedValue(new Error('network'))
      await clickFind()
      expect(toastError).toHaveBeenCalledWith('Update failed — check your connection and try again.')
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
      await settleProbes()
      expect(refresh).not.toHaveBeenCalled()
    })
  })
}

// Failure caught: one guard's lookup write + refresh (the refresh can take seconds) greyed out EVERY other guard's buttons through the
// tab-wide transition flag, so an admin could not start a second guard's fix until the first finished (hard rule h21).
for (const c of CLIENTS) {
  describe(`${c.name} per-row busy state`, () => {
    beforeEach(() => {
      cleanup()
      __resetUrlParamsOptimistic()
      stubPing()
      refresh.mockReset(); push.mockReset(); geocodeTravelRow.mockReset(); geocodeUngraded.mockReset()
    })
    afterEach(() => { cleanup(); resetSafeRefresh(); safeRefreshOverride = null })

    // Failure caught: the busy mark cleared the moment the safe refresh resolved, which is BEFORE the refreshed rows land, so an admin could click a
    // stale same-row button (e.g. "Accept grade…") on the old row. The helper's `onRefreshed` runs inside the refresh transition, so the clear rides with the new rows.
    it("guard A's buttons stay disabled after the refresh was issued, until the refresh's onRefreshed callback runs", async () => {
      let landed: (() => void) | undefined
      let transition: unknown
      safeRefreshOverride = async (opts) => { landed = opts.onRefreshed; transition = opts.startTransition; return 'refreshed' }
      geocodeTravelRow.mockResolvedValue({ ok: true, message: 'Home address found on the map.' })
      c.mount(TWO_SECTIONS)
      fireEvent.click(findBtn('e1'))
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Home address found on the map.'))
      await settleProbes()
      for (const b of actionButtons('e1')) expect(b).toBeDisabled()
      expect(landed).toBeDefined()
      // Without the transition the clear is an urgent update that commits before the refreshed rows land (the helper runs onRefreshed inside it).
      expect(transition).toBeInstanceOf(Function)
      await act(async () => { landed!() })
      await waitFor(() => expect(findBtn('e1')).toBeEnabled())
    })

    it("while guard A's lookup is still awaiting, guard B's button is enabled and guard A's buttons are disabled", async () => {
      let finishA: (v: { ok: boolean }) => void = () => {}
      geocodeTravelRow.mockImplementation(() => new Promise((res) => { finishA = res }))
      c.mount(TWO_SECTIONS)
      fireEvent.click(findBtn('e1'))
      await waitFor(() => expect(findBtn('e1')).toBeDisabled())
      for (const b of actionButtons('e1')) expect(b).toBeDisabled()
      expect(findBtn('e2')).toBeEnabled()
      finishA({ ok: true })
      await waitFor(() => expect(findBtn('e1')).toBeEnabled())
    })
  })
}

describe('TravelTabClient bulk "Find all missing homes on map"', () => {
  beforeEach(() => { cleanup(); __resetUrlParamsOptimistic(); stubPing(); geocodeTravelRow.mockReset(); geocodeUngraded.mockReset() })
  afterEach(() => { cleanup(); resetSafeRefresh() })

  it('one guard busy leaves the bulk button enabled; a running bulk disables the row buttons it would rewrite', async () => {
    let finishRow: (v: { ok: boolean }) => void = () => {}
    let finishBulk: (v: { ok: boolean }) => void = () => {}
    geocodeTravelRow.mockImplementation(() => new Promise((res) => { finishRow = res }))
    geocodeUngraded.mockImplementation(() => new Promise((res) => { finishBulk = res }))
    renderTravel(TWO_SECTIONS)
    const findA = () => tableRow('Juan Cruz').getByRole('button', { name: 'Find on map for Juan Cruz' })
    const findB = () => tableRow('Maria Reyes').getByRole('button', { name: 'Find on map for Maria Reyes' })
    fireEvent.click(findA())
    await waitFor(() => expect(findA()).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Find all missing homes on map' })).toBeEnabled()
    finishRow({ ok: true })
    await waitFor(() => expect(findA()).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: 'Find all missing homes on map' }))
    await dialog()
    fireEvent.click(await dialogBtn('Find on map'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Finding…' })).toBeDisabled())
    expect(findA()).toBeDisabled()
    expect(findB()).toBeDisabled()
    finishBulk({ ok: true })
    await waitFor(() => expect(findB()).toBeEnabled())
  })

  // Failure caught: up to 100 paid map lookups started with one click and no question. Cancel must call nothing; Confirm calls the action once.
  it('asks first (up to 100 lookups): Cancel calls nothing, Confirm calls the action once', async () => {
    geocodeUngraded.mockResolvedValue({ ok: true, message: 'Done.' })
    renderTravel(TWO_SECTIONS)
    fireEvent.click(screen.getByRole('button', { name: 'Find all missing homes on map' }))
    expect((await dialog()).textContent).toContain('100 map lookups')
    fireEvent.click(await dialogBtn('Cancel'))
    expect(geocodeUngraded).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Find all missing homes on map' }))
    await dialog()
    await act(async () => { fireEvent.click(await dialogBtn('Find on map')) })
    await waitFor(() => expect(geocodeUngraded).toHaveBeenCalledTimes(1))
  })
})

// Failure caught: "Accept grade…" wrote an admin-verified grade the moment it was clicked. Cancel must write nothing; Confirm writes it once for that guard.
describe('TravelTabClient "Accept grade…"', () => {
  const doubtful = travelRow({
    id: 'e5', guardName: 'Ana Lim', guardCode: 'G-5', hasHomeCoords: true, homePrecision: 'rooftop', computedGrade: 'C', grade: 'A', gradeSource: 'claimed',
    verification: 'flagged', status: 'flagged',
  })
  beforeEach(() => { cleanup(); __resetUrlParamsOptimistic(); stubPing(); acceptComputedGrade.mockReset(); searchString = 'tab=travel' })
  afterEach(() => { cleanup(); resetSafeRefresh() })

  it('is the main action of a row whose grade is doubtful; Cancel writes nothing, Confirm accepts once', async () => {
    acceptComputedGrade.mockResolvedValue({ ok: true, message: 'Accepted grade C.' })
    renderTravel([{ rows: [doubtful], totalRows: 1 }])
    const accept = () => tableRow('Ana Lim').getByRole('button', { name: 'Accept grade… for Ana Lim' })
    fireEvent.click(accept())
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    expect(acceptComputedGrade).not.toHaveBeenCalled()
    fireEvent.click(accept())
    await dialog()
    await act(async () => { fireEvent.click(await dialogBtn('Accept grade')) })
    await waitFor(() => expect(acceptComputedGrade).toHaveBeenCalledTimes(1))
    expect(acceptComputedGrade).toHaveBeenCalledWith('e5', 'C')
  })

  it('a viewer who cannot edit gets no action buttons at all', () => {
    renderTravel([{ rows: [doubtful], totalRows: 1 }], false)
    expect(screen.queryByRole('button', { name: /Accept grade|Find on map|Ask to re-confirm/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Action ···/ })).toBeNull()
  })
})

// Failure caught: marking an address "can't be fixed" (it drops the guard from HR's list) happened without the page-owned dialog, or a note typed for one
// guard leaked into the next. Undo has no question; Find all asks first (up to 100 paid lookups).
describe('AddressFixTabClient dialogs', () => {
  const noCity = travelRow({ id: 'e1', guardName: 'Juan Cruz', guardCode: 'G-1', addressFixCategory: 'no_city', status: 'ungraded' })
  const dismissed = travelRow({ id: 'e2', guardName: 'Maria Reyes', guardCode: 'G-2', addressFixCategory: 'dismissed', status: 'ungraded' })
  beforeEach(() => {
    cleanup(); __resetUrlParamsOptimistic(); stubPing()
    dismissAddressFix.mockReset(); undismissAddressFix.mockReset(); geocodeUngraded.mockReset()
  })
  afterEach(() => { cleanup(); resetSafeRefresh() })

  async function openCantFix(guard: string) {
    // Radix opens its menu on Enter / Space on the trigger (jsdom has no pointer events for it).
    fireEvent.keyDown(tableRow(guard).getByRole('button', { name: `Action ··· for ${guard}` }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: "Can't be fixed…" }))
  }

  it('"Can\'t be fixed…" opens one dialog: Cancel writes nothing, Confirm writes once with the typed note', async () => {
    dismissAddressFix.mockResolvedValue({ ok: true, message: 'Marked.' })
    renderAddressFix([{ rows: [noCity, travelRow({ id: 'e3', guardName: 'Ana Lim', guardCode: 'G-3', addressFixCategory: 'no_city' })], totalRows: 2 }])
    await openCantFix('Juan Cruz')
    expect(await screen.findAllByRole('dialog')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(dismissAddressFix).not.toHaveBeenCalled()

    await openCantFix('Juan Cruz')
    fireEvent.change(await screen.findByLabelText(/Note/), { target: { value: 'rural' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: "Mark can't be fixed" })) })
    await waitFor(() => expect(dismissAddressFix).toHaveBeenCalledTimes(1))
    expect(dismissAddressFix).toHaveBeenCalledWith('e1', 'rural')
  })

  it('Undo on a dismissed row is one click, no question', async () => {
    undismissAddressFix.mockResolvedValue({ ok: true, message: 'Back on the list.' })
    renderAddressFix([{ rows: [noCity, dismissed], totalRows: 2 }])
    await act(async () => { fireEvent.click(tableRow('Maria Reyes').getByRole('button', { name: 'Undo for Maria Reyes' })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(undismissAddressFix).toHaveBeenCalledWith('e2'))
  })

  it('"Find all missing homes on map" asks first: Cancel calls nothing, Confirm calls the action once', async () => {
    geocodeUngraded.mockResolvedValue({ ok: true, message: 'Done.' })
    renderAddressFix([{ rows: [noCity], totalRows: 1 }])
    const open = () => fireEvent.click(screen.getByRole('button', { name: /Find all missing homes on map \(1 left\)/ }))
    open()
    expect((await dialog()).textContent).toContain('100 map lookups')
    fireEvent.click(await dialogBtn('Cancel'))
    expect(geocodeUngraded).not.toHaveBeenCalled()
    open()
    await dialog()
    await act(async () => { fireEvent.click(await dialogBtn('Find on map')) })
    await waitFor(() => expect(geocodeUngraded).toHaveBeenCalledTimes(1))
  })

  // Failure caught: a double-click on the confirm started the bulk lookup twice (up to 200 paid map calls, two audit entries): the dialog stays clickable
  // while it closes. Both clicks land before React re-renders, as in a fast double-click.
  it('a double-click on the confirm calls the bulk lookup once', async () => {
    geocodeUngraded.mockResolvedValue({ ok: true, message: 'Done.' })
    renderAddressFix([{ rows: [noCity], totalRows: 1 }])
    fireEvent.click(screen.getByRole('button', { name: /Find all missing homes on map \(1 left\)/ }))
    const confirm = await dialogBtn('Find on map')
    await act(async () => { fireEvent.click(confirm); fireEvent.click(confirm) })
    await waitFor(() => expect(geocodeUngraded).toHaveBeenCalledTimes(1))
  })
})

// Failure caught: a copied Travel link ending in ?row=<id> opened with that guard's working closed (the old list opened it and wrote it back on toggle).
describe('TravelTabClient ?row=', () => {
  const ana = travelRow({ id: 'e5', guardName: 'Ana Lim', guardCode: 'G-5', hasHomeCoords: true, computedGrade: 'C', status: 'ungraded' })
  beforeEach(() => { cleanup(); __resetUrlParamsOptimistic(); stubPing() })
  afterEach(() => { cleanup(); resetSafeRefresh(); searchString = 'tab=travel'; window.history.replaceState(null, '', '/') })

  it('opens the named guard\'s working on load, and a toggle writes ?row= without navigating', () => {
    searchString = 'tab=travel&row=e5'
    window.history.replaceState(null, '', '/dashboard/admin/deployment/accessibility?tab=travel&row=e5')
    renderTravel([{ rows: [ana], totalRows: 1 }])
    const toggle = () => tableRow('Ana Lim').getByRole('button', { name: /details for Ana Lim/i })
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(window.location.search).not.toContain('row=')
    fireEvent.click(toggle())
    expect(window.location.search).toContain('row=e5')
    expect(push).not.toHaveBeenCalled()
  })

  // Failure caught: on a phone the shared ?row= link still opened a collapsed card, and opening Details there never wrote row= (the card kept its own state).
  it('the phone card\'s Details opens for ?row= and writes it back on a toggle', () => {
    searchString = 'tab=travel&row=e5'
    window.history.replaceState(null, '', '/dashboard/admin/deployment/accessibility?tab=travel&row=e5')
    renderTravel([{ rows: [ana], totalRows: 1 }])
    const cardToggle = () => screen.getByRole('button', { name: 'Details' })
    expect(cardToggle().getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(cardToggle())
    expect(cardToggle().getAttribute('aria-expanded')).toBe('false')
    expect(window.location.search).not.toContain('row=')
    fireEvent.click(cardToggle())
    expect(window.location.search).toContain('row=e5')
    expect(push).not.toHaveBeenCalled()
  })
})
