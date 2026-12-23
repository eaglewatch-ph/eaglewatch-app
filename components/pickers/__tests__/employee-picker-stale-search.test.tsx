/** @vitest-environment jsdom */
// Out-of-order search responses (#1583): a slow response for an earlier query
// ('Mar') must never overwrite the list, the "fresh" marker (resultsQ, which
// gates Enter-to-pick) or the loading flag once a newer query ('Maria') has
// been typed. Deferred promises let each test settle the two searches in the
// order that used to break.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import EmployeePicker from '../EmployeePicker'
import { searchEmployees } from '@/lib/employee-search'
import { searchEmployeesOffline } from '@/lib/offline/offline-search'

vi.mock('@/lib/employee-search', () => ({
  searchEmployees: vi.fn(async () => []),
  getEmployeeById: vi.fn(async () => null),
}))
vi.mock('@/lib/offline/offline-search', () => ({
  searchEmployeesOffline: vi.fn(async () => []),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))

function row(id: string, full_name: string) {
  return {
    id, full_name, position: 'Guard', guard_code: id.toUpperCase(), status: 'on_duty',
    photo_url: null, detachment_id: null, detachment_name: null,
  }
}
const MAR_HIT = row('e-1', 'Mario Reyes')
const MARIA_HIT = row('e-2', 'Maria Santos')
const CACHED_HIT = row('e-3', 'Marco Cached')

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function hidden(container: HTMLElement, name: string) {
  return container.querySelector(`input[type="hidden"][name="${name}"]`) as HTMLInputElement
}
function searchBox() {
  return screen.getByPlaceholderText('Search employee') as HTMLInputElement
}
async function typeQuery(text: string) {
  vi.useFakeTimers()
  try {
    fireEvent.change(searchBox(), { target: { value: text } })
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
  } finally {
    vi.useRealTimers()
  }
}
async function settle(fn: () => void) {
  await act(async () => { fn(); await Promise.resolve() })
}

beforeEach(() => {
  vi.mocked(searchEmployees).mockReset()
  vi.mocked(searchEmployees).mockResolvedValue([])
  vi.mocked(searchEmployeesOffline).mockReset()
  vi.mocked(searchEmployeesOffline).mockResolvedValue([])
})

// Type 'Mar' (slow) then 'Maria' (fast); returns the two deferreds.
async function startTwoSearches() {
  const slow = deferred<ReturnType<typeof row>[]>()
  const fast = deferred<ReturnType<typeof row>[]>()
  vi.mocked(searchEmployees).mockReturnValueOnce(slow.promise as never)
  vi.mocked(searchEmployees).mockReturnValueOnce(fast.promise as never)
  const utils = render(<form><EmployeePicker name="guard" placeholder="Search employee" /></form>)
  await typeQuery('Mar')
  await typeQuery('Maria')
  expect(searchEmployees).toHaveBeenCalledTimes(2)
  return { slow, fast, ...utils }
}

describe('EmployeePicker: out-of-order search responses are ignored', () => {
  it('a slow earlier response settling after the newer one does not overwrite the list or resultsQ', async () => {
    const { slow, fast, container } = await startTwoSearches()
    await settle(() => fast.resolve([MARIA_HIT]))
    expect(screen.getByText('Maria Santos')).toBeTruthy()
    await settle(() => slow.resolve([MAR_HIT]))
    expect(screen.getByText('Maria Santos')).toBeTruthy()
    expect(screen.queryByText('Mario Reyes')).toBeNull()
    // resultsQ stayed 'Maria': Enter still counts the list as fresh and picks it
    fireEvent.keyDown(searchBox(), { key: 'Enter' })
    expect(hidden(container, 'guard').value).toBe('e-2')
  })

  it('a stale response settling FIRST does not clear loading or show its rows', async () => {
    const { slow, fast, container } = await startTwoSearches()
    await settle(() => slow.resolve([MAR_HIT]))
    expect(screen.getByText('Searching…')).toBeTruthy()
    expect(screen.queryByText('Mario Reyes')).toBeNull()
    // still loading, so Enter must not pick anything from the stale list
    fireEvent.keyDown(searchBox(), { key: 'Enter' })
    expect(hidden(container, 'guard').value).toBe('')
    await settle(() => fast.resolve([MARIA_HIT]))
    expect(screen.queryByText('Searching…')).toBeNull()
    expect(screen.getByText('Maria Santos')).toBeTruthy()
  })

  it('a stale offline-fallback (online call rejects late) does not overwrite the newer results', async () => {
    const { slow, fast } = await startTwoSearches()
    vi.mocked(searchEmployeesOffline).mockResolvedValue([CACHED_HIT] as never)
    await settle(() => fast.resolve([MARIA_HIT]))
    await settle(() => slow.reject(new TypeError('Failed to fetch')))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('Maria Santos')).toBeTruthy()
    expect(screen.queryByText('Marco Cached')).toBeNull()
    expect(screen.queryByText(/Offline — showing saved list/)).toBeNull()
  })

  it('a stale failure (online and offline both throw) does not clear the newer results or loading', async () => {
    const { slow, fast } = await startTwoSearches()
    vi.mocked(searchEmployeesOffline).mockRejectedValue(new Error('no cache'))
    await settle(() => slow.reject(new TypeError('Failed to fetch')))
    await act(async () => { await Promise.resolve() })
    // stale failure must not end the newer search's loading state
    expect(screen.getByText('Searching…')).toBeTruthy()
    await settle(() => fast.resolve([MARIA_HIT]))
    expect(screen.getByText('Maria Santos')).toBeTruthy()
  })
})

// Catches: a typed search the server REFUSES (a user who lost supervisor access: Forbidden) still listing the phone's former saved roster as pickable
// rows, while a search whose signal drops mid-flight keeps the field form fillable from that roster.
describe('EmployeePicker typed search falls back to the saved roster only on a network failure', () => {
  it('online search drops mid-flight (network error): the saved roster answers', async () => {
    vi.mocked(searchEmployees).mockRejectedValue(new TypeError('Failed to fetch')) // what a dropped request throws
    vi.mocked(searchEmployeesOffline).mockResolvedValue([CACHED_HIT] as never)
    render(<form><EmployeePicker name="guard" placeholder="Search employee" /></form>)
    await typeQuery('Mar')
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('Marco Cached')).toBeTruthy()
  })

  it('online search refused (Forbidden): no rows, the saved roster is not consulted', async () => {
    vi.mocked(searchEmployees).mockRejectedValue(new Error('Forbidden'))
    vi.mocked(searchEmployeesOffline).mockResolvedValue([CACHED_HIT] as never)
    render(<form><EmployeePicker name="guard" placeholder="Search employee" /></form>)
    await typeQuery('Mar')
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText('Marco Cached')).toBeNull()
    expect(searchEmployeesOffline).not.toHaveBeenCalled()
  })

  // Catches: a search that FAILED (server error, refusal) reading "No matching employees." — the user concludes the guard does not exist.
  it('a failed (non-network) search says so, not "No matching employees."; the next search clears it', async () => {
    vi.mocked(searchEmployees).mockRejectedValueOnce(new Error('Forbidden: secret detail'))
    render(<form><EmployeePicker name="guard" placeholder="Search employee" /></form>)
    await typeQuery('Mar')
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText("Couldn't search right now. Try again.")).toBeTruthy()
    expect(screen.queryByText('No matching employees.')).toBeNull()
    expect(screen.queryByText(/secret detail/)).toBeNull()
    // empty (not rows) so rows cannot hide a failure message that was never cleared
    vi.mocked(searchEmployees).mockResolvedValueOnce([])
    await typeQuery('Zzz')
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText("Couldn't search right now. Try again.")).toBeNull()
    expect(screen.getByText('No matching employees.')).toBeTruthy()
  })

  it('a network drop whose saved-roster fallback also throws says the search failed', async () => {
    vi.mocked(searchEmployees).mockRejectedValue(new TypeError('Failed to fetch'))
    vi.mocked(searchEmployeesOffline).mockRejectedValue(new Error('no cache'))
    render(<form><EmployeePicker name="guard" placeholder="Search employee" /></form>)
    await typeQuery('Mar')
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText("Couldn't search right now. Try again.")).toBeTruthy()
    expect(screen.queryByText('No matching employees.')).toBeNull()
  })

  it('a genuine empty result still says "No matching employees."', async () => {
    render(<form><EmployeePicker name="guard" placeholder="Search employee" /></form>)
    await typeQuery('Zzz')
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('No matching employees.')).toBeTruthy()
    expect(screen.queryByText("Couldn't search right now. Try again.")).toBeNull()
  })
})

// #3013: the "Recently filed for" chips must obey the picker's current filters. Failure caught: a supervisor (employeeTypes guard-only roster filter) is
// offered an office employee they picked before the filter existed, and only learns it is refused after filling the whole movement form.
describe('EmployeePicker recents are revalidated against searchOpts (#3013)', () => {
  const GUARD = { ...row('e-10', 'Gina Guard'), employee_type: 'guard' }
  const OFFICE = { ...row('e-11', 'Olive Office'), employee_type: 'office' }

  beforeEach(() => {
    window.localStorage.setItem('ew:recent-guards:movement-test', JSON.stringify([OFFICE, GUARD]))
    // the server search honours ids + employeeTypes, as lib/employee-search.ts does
    vi.mocked(searchEmployees).mockImplementation((async (_q: string, opts: { ids?: string[]; employeeTypes?: string[] } = {}) =>
      [GUARD, OFFICE].filter((r) => (opts.ids ?? []).includes(r.id) && (!opts.employeeTypes || opts.employeeTypes.includes(r.employee_type)))) as never)
  })

  it('offers only the recents the current employeeTypes filter still returns, and none before the check answers', async () => {
    const gate = deferred<unknown[]>()
    vi.mocked(searchEmployees).mockReturnValueOnce(gate.promise as never)
    render(<form><EmployeePicker name="guard" placeholder="Search employee" recentKey="movement-test" searchOpts={{ employeeTypes: ['guard'] }} /></form>)
    await act(async () => { await Promise.resolve() })
    // unverified: no chip at all (not even the guard)
    expect(screen.queryByText('Gina Guard')).toBeNull()
    expect(screen.queryByText('Olive Office')).toBeNull()
    await settle(() => gate.resolve([GUARD]))
    expect(screen.getByText('Gina Guard')).toBeTruthy()
    expect(screen.queryByText('Olive Office')).toBeNull()
    expect(searchEmployees).toHaveBeenCalledWith('', expect.objectContaining({ employeeTypes: ['guard'], ids: ['e-11', 'e-10'] }))
  })

  it('still offers every recent when the picker has no filter (allow)', async () => {
    render(<form><EmployeePicker name="guard" placeholder="Search employee" recentKey="movement-test" /></form>)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByText('Gina Guard')).toBeTruthy()
    expect(screen.getByText('Olive Office')).toBeTruthy()
  })

  // Failure caught: a guard transferred from detachment A to B since they were last picked; the chip handed the localStorage copy (A) to onChange, so
  // Quick File pre-filled the movement / request forms with the old detachment.
  it('hands the fresh server row, not the stored copy, to onChange when a chip is clicked', async () => {
    const STALE = { ...GUARD, detachment_id: 'det-a', detachment_name: 'Site A' }
    const FRESH = { ...GUARD, detachment_id: 'det-b', detachment_name: 'Site B' }
    window.localStorage.setItem('ew:recent-guards:movement-test', JSON.stringify([STALE]))
    vi.mocked(searchEmployees).mockResolvedValue([FRESH] as never)
    const onChange = vi.fn()
    render(<form><EmployeePicker name="guard" placeholder="Search employee" recentKey="movement-test" onChange={onChange} /></form>)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    fireEvent.click(screen.getByText('Gina Guard'))
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 'e-10', detachment_id: 'det-b', detachment_name: 'Site B' }))
    expect(JSON.parse(window.localStorage.getItem('ew:recent-guards:movement-test') as string)[0].detachment_id).toBe('det-b')
  })
})

// #310. Catches: the "Recently filed for" chips disappearing on a phone with no signal (or when the online check fails), although the saved roster can
// answer the same question, so a guard who files from a site with no coverage had to search for the name again.
describe('EmployeePicker recents offline and when the online check fails (#310)', () => {
  const GUARD = { ...row('e-10', 'Gina Guard'), employee_type: 'guard' }
  const OFFICE = { ...row('e-11', 'Olive Office'), employee_type: 'office' }

  beforeEach(() => {
    window.localStorage.setItem('ew:recent-guards:movement-test', JSON.stringify([OFFICE, GUARD]))
    // the saved-roster search honours ids + employeeTypes, as lib/offline/offline-search.ts does
    vi.mocked(searchEmployeesOffline).mockImplementation((async (_q: string, opts: { ids?: string[]; employeeTypes?: string[] } = {}) =>
      [GUARD, OFFICE].filter((r) => (opts.ids ?? []).includes(r.id) && (!opts.employeeTypes || opts.employeeTypes.includes(r.employee_type)))) as never)
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('offline: a chip for a recent the saved roster returns, none for one its filters exclude, and no server call', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    render(<form><EmployeePicker name="guard" placeholder="Search employee" recentKey="movement-test" searchOpts={{ employeeTypes: ['guard'] }} /></form>)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByText('Gina Guard')).toBeTruthy()
    expect(screen.queryByText('Olive Office')).toBeNull()
    expect(searchEmployees).not.toHaveBeenCalled()
    expect(searchEmployeesOffline).toHaveBeenCalledWith('', expect.objectContaining({ employeeTypes: ['guard'], ids: ['e-11', 'e-10'] }))
  })

  it('online but the lookup rejects: the chips come from the saved roster, still filtered', async () => {
    vi.mocked(searchEmployees).mockRejectedValue(new TypeError('Failed to fetch')) // what a dropped request throws
    render(<form><EmployeePicker name="guard" placeholder="Search employee" recentKey="movement-test" searchOpts={{ employeeTypes: ['guard'] }} /></form>)
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByText('Gina Guard')).toBeTruthy()
    expect(screen.queryByText('Olive Office')).toBeNull()
  })

  // Catches: a user who lost supervisor access (the lookup throws Forbidden) still getting selectable chips from the phone's former saved roster.
  it('online but the lookup is refused (Forbidden): no chips, the saved roster is not consulted', async () => {
    vi.mocked(searchEmployees).mockRejectedValue(new Error('Forbidden'))
    render(<form><EmployeePicker name="guard" placeholder="Search employee" recentKey="movement-test" searchOpts={{ employeeTypes: ['guard'] }} /></form>)
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByText('Gina Guard')).toBeNull()
    expect(searchEmployeesOffline).not.toHaveBeenCalled()
  })

  it('online lookup AND saved roster both fail: no chip, no crash', async () => {
    vi.mocked(searchEmployees).mockRejectedValue(new TypeError('Failed to fetch')) // what a dropped request throws
    vi.mocked(searchEmployeesOffline).mockRejectedValue(new Error('no cache'))
    render(<form><EmployeePicker name="guard" placeholder="Search employee" recentKey="movement-test" /></form>)
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(screen.queryByText('Gina Guard')).toBeNull()
  })
})
