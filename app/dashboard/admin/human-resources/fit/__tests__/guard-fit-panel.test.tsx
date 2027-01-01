import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from 'sonner'
import { SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// The failures caught: after picking one guard there was no way to pick another; a URL change (Back / Forward) left the
// page on the old guard; a late or rejected call left the wrong guard's answer, a blank list or a skeleton on screen.
const m = vi.hoisted(() => ({
  replace: vi.fn(),
  refresh: vi.fn(),
  suggest: vi.fn(),
  roadCheck: vi.fn(),
  bands: vi.fn(),
  breadcrumb: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: m.replace, refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.breadcrumb }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2027-01-01' }))
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ defaultValue, onChange }: { defaultValue: string; onChange: (e: { id: string; full_name: string } | null) => void }) => (
    <div data-testid="picker" data-value={defaultValue}>
      <button type="button" onClick={() => onChange({ id: 'g-a', full_name: 'Demo A' })}>pick A</button>
      <button type="button" onClick={() => onChange({ id: 'g-b', full_name: 'Demo B' })}>pick B</button>
      <button type="button" onClick={() => onChange(null)}>clear guard</button>
    </div>
  ),
}))
vi.mock('../../placement-finder/PlacementMap.dynamic', () => ({ PlacementMapDynamic: () => null }))
vi.mock('../../placement-finder/SiteCard', () => ({ SiteCard: ({ site }: { site: { name: string } }) => <div>{site.name}</div> }))
vi.mock('../../placement-finder/actions', () => ({ loadCrewExperienceBands: m.bands }))
vi.mock('../actions', () => ({ suggestBetterPlacements: m.suggest, roadCheckTopPlacements: m.roadCheck }))

import { FitGuardClient } from '../FitGuardClient'

const ROAD_BUTTON = /road.?check|check road travel/i

function viewFor(id: string, site: string) {
  return {
    ok: true as const,
    view: {
      inputs: {
        guard: {
          id, birth_date: null, height_feet: null, height_inches: null, educational_attainment: null, status: 'on_duty', startDate: null,
          signals: { iasCaseCount: 0, iasPenaltyTotal: 0, violationCount: 0, experienceMonths: null, training: { enrolled: false, requiredComplete: null, overallPct: null } },
        },
        fullName: `Demo ${id}`, guardCode: 'D-1', detachmentId: null, detachmentName: null, currentSiteSince: null,
        hasHomeGeocode: true, city: null, gender: null, travelClaimRaw: null,
      },
      origin: { lat: 1, lng: 2, source: 'home' as const, label: 'home address' },
      sites: [{ detachmentId: 'd1', name: site, fit: { overall: 90, subscores: [] } }],
      searchedGuardYears: null,
    },
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const client = (id: string | null) => <FitGuardClient initialGuardId={id} initialGuardLabel={id ? `Demo ${id}` : null} />
const guardsAsked = () => m.suggest.mock.calls.map((c) => c[0].guardId)

beforeEach(() => {
  vi.clearAllMocks()
  stubPing()
  m.suggest.mockImplementation(async ({ guardId }: { guardId: string }) => viewFor(guardId, `Site for ${guardId}`))
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('Guard Fit client: choosing the guard', () => {
  it('keeps the picker after a guard is chosen, so another guard can be chosen', async () => {
    render(client('g-a'))
    await screen.findByText('Site for g-a')
    fireEvent.click(screen.getByRole('button', { name: 'pick B' }))
    await screen.findByText('Site for g-b')
    expect(m.replace).toHaveBeenLastCalledWith('/dashboard/admin/human-resources/fit?employeeId=g-b')
    expect(screen.getByTestId('picker').dataset.value).toBe('g-b')
  })

  it('follows ?employeeId= when the URL changes (Back / Forward)', async () => {
    const { rerender } = render(client('g-a'))
    await screen.findByText('Site for g-a')
    rerender(client('g-b'))
    await screen.findByText('Site for g-b')
    expect(screen.queryByText('Site for g-a')).toBeNull()
    expect(screen.getByTestId('picker').dataset.value).toBe('g-b')
    rerender(client(null))
    await waitFor(() => expect(screen.queryByText('Site for g-b')).toBeNull())
    expect(screen.getByTestId('picker').dataset.value).toBe('')
  })

  it('drops the answer for a guard that is no longer chosen', async () => {
    const first = deferred<ReturnType<typeof viewFor>>()
    m.suggest.mockImplementationOnce(() => first.promise)
    render(client('g-a'))
    await waitFor(() => expect(guardsAsked()).toEqual(['g-a']))
    fireEvent.click(screen.getByRole('button', { name: 'pick B' }))
    await screen.findByText('Site for g-b')
    await act(async () => { first.resolve(viewFor('g-a', 'Site for g-a')) })
    expect(screen.getByText('Site for g-b')).toBeTruthy()
    expect(screen.queryByText('Site for g-a')).toBeNull()
  })

  it('drops the answer that arrives after the guard was cleared', async () => {
    const first = deferred<ReturnType<typeof viewFor>>()
    m.suggest.mockImplementationOnce(() => first.promise)
    render(client('g-a'))
    await waitFor(() => expect(guardsAsked()).toEqual(['g-a']))
    fireEvent.click(screen.getByRole('button', { name: 'clear guard' }))
    await act(async () => { first.resolve(viewFor('g-a', 'Site for g-a')) })
    expect(screen.queryByText('Site for g-a')).toBeNull()
    expect(screen.queryByLabelText('Scoring sites')).toBeNull()
    expect(m.replace).toHaveBeenLastCalledWith('/dashboard/admin/human-resources/fit')
  })
})

describe('Guard Fit client: a call that is rejected', () => {
  it('shows fixed retry text, refreshes once, and Retry asks again', async () => {
    m.suggest.mockRejectedValueOnce(new Error('socket hang up'))
    render(client('g-a'))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load the site suggestions. Check your connection and try again.")
    expect(alert.textContent).not.toContain('socket hang up')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'human-resources:fit:suggest')
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Site for g-a')
    expect(guardsAsked()).toEqual(['g-a', 'g-a'])
  })

  // The answering read revalidates nothing: the re-read an earlier rejected call owes must run, not vanish with the toast.
  it('runs the owed re-read once a later call answers', async () => {
    const ping = stubPing({ reachable: false })
    m.suggest.mockRejectedValueOnce(new Error('socket hang up'))
    render(client('g-a'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    ping.setReachable(true)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Site for g-a')
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  // The toast stays until something says the server answered: a Retry that works must not leave "can't reach the server" up.
  it('closes the connection-lost toast once a later call answers', async () => {
    stubPing({ reachable: false })
    m.suggest.mockRejectedValueOnce(new Error('socket hang up'))
    m.roadCheck.mockResolvedValue({ ok: true, routes: [] })
    m.bands.mockResolvedValue({})
    render(client('g-a'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    const answered = async (act_: () => void) => {
      vi.mocked(toast.dismiss).mockClear()
      act_()
      await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID))
    }
    await answered(() => fireEvent.click(screen.getByRole('button', { name: 'Retry' })))
    await screen.findByText('Site for g-a')
    await answered(() => fireEvent.click(screen.getByRole('button', { name: ROAD_BUTTON })))
    await answered(() => fireEvent.click(screen.getByRole('button', { name: 'Crew experience' })))
  })

  it('says the user is signed out, and does not re-read', async () => {
    m.suggest.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(client('g-a'))
    expect((await screen.findByRole('alert')).textContent).toContain(SIGNED_OUT_NOTE)
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })

  it('says the crew experience colours could not be loaded, and Retry asks again', async () => {
    m.bands.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({})
    render(client('g-a'))
    await screen.findByText('Site for g-a')
    fireEvent.click(screen.getByRole('button', { name: 'Crew experience' }))
    expect((await screen.findByRole('alert')).textContent).toContain("Couldn't load crew experience")
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(m.bands).toHaveBeenCalledTimes(2)
  })
})

describe('Guard Fit client: the road check', () => {
  it('leaves the list on screen while it runs, and shows its failure with Retry', async () => {
    const road = deferred<{ ok: false; error: string }>()
    m.roadCheck.mockImplementationOnce(() => road.promise)
    render(client('g-a'))
    await screen.findByText('Site for g-a')
    fireEvent.click(screen.getByRole('button', { name: ROAD_BUTTON }))
    await waitFor(() => expect(m.roadCheck).toHaveBeenCalledWith('g-a', ['d1']))
    expect(screen.getByText('Site for g-a')).toBeTruthy()
    expect(screen.queryByLabelText('Scoring sites')).toBeNull()
    await act(async () => { road.resolve({ ok: false, error: "Road travel couldn't be checked. Try again." }) })
    expect(screen.getByRole('alert').textContent).toContain("Road travel couldn't be checked.")
    expect(screen.getByText('Site for g-a')).toBeTruthy()
    m.roadCheck.mockResolvedValueOnce({ ok: true, routes: [{ detachmentId: 'd1', roadKm: 4.2, minutes: 75 }] })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/4\.2 km/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows fixed text for a rejected road check and keeps the list', async () => {
    m.roadCheck.mockRejectedValueOnce(new Error('socket hang up'))
    render(client('g-a'))
    await screen.findByText('Site for g-a')
    fireEvent.click(screen.getByRole('button', { name: ROAD_BUTTON }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Road check failed — check your connection and try again.')
    expect(screen.getByText('Site for g-a')).toBeTruthy()
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  // Both guards' lists hold the same site: a road distance from the first guard's home must not appear under the second.
  it('never shows one guard a road distance measured for another', async () => {
    const road = deferred<{ ok: true; routes: { detachmentId: string; roadKm: number; minutes: number }[] }>()
    m.roadCheck
      .mockResolvedValueOnce({ ok: true, routes: [{ detachmentId: 'd1', roadKm: 4.2, minutes: 20 }] })
      .mockImplementationOnce(() => road.promise)
    render(client('g-a'))
    await screen.findByText('Site for g-a')
    fireEvent.click(screen.getByRole('button', { name: ROAD_BUTTON }))
    await screen.findByText(/4\.2 km/)
    fireEvent.click(screen.getByRole('button', { name: ROAD_BUTTON }))
    await waitFor(() => expect(m.roadCheck).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: 'pick B' }))
    await screen.findByText('Site for g-b')
    expect(screen.queryByText(/4\.2 km/)).toBeNull()
    await act(async () => { road.resolve({ ok: true, routes: [{ detachmentId: 'd1', roadKm: 9.9, minutes: 30 }] }) })
    expect(screen.queryByText(/9\.9 km/)).toBeNull()
  })
})

describe('Guard Fit client: a guard whose home is not on the map', () => {
  const withoutHome = (origin: { lat: number; lng: number; source: 'current_site'; label: string } | null) => {
    const { view } = viewFor('g-a', 'Site for g-a')
    return {
      ok: true,
      view: { ...view, origin, sites: origin ? view.sites : [], inputs: { ...view.inputs, detachmentId: 'd9', detachmentName: 'Demo Post', hasHomeGeocode: false } },
    }
  }

  // The summary above names the assigned site: the warning must not deny it (the site is only unusable to measure from).
  it('does not say an assigned guard has no current site', async () => {
    m.suggest.mockResolvedValue(withoutHome(null))
    render(client('g-a'))
    await screen.findByText('Demo Post')
    expect(document.body.textContent).toContain("distance can't be measured")
    expect(document.body.textContent).not.toContain('they have no current site')
  })

  // The road check needs home coordinates, so here it could only ever answer with an error.
  it('offers no road check when the km are from the current site', async () => {
    m.suggest.mockResolvedValue(withoutHome({ lat: 1, lng: 2, source: 'current_site', label: 'current site (Demo Post)' }))
    render(client('g-a'))
    await screen.findByText('Site for g-a')
    expect(screen.queryByRole('button', { name: ROAD_BUTTON })).toBeNull()
  })
})
