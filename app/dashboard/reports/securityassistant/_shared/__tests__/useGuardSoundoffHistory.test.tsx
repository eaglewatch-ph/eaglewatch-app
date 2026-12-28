import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

// The last-30-days sound-off history on the two new-inspection forms (issue 402): offline, a late answer, a refusal and a
// lookup that never answers must never read as "Loading" for ever, as another guard's record, or as "none".
// What the route answers for each list: a JSON body (200), or a whole `reply()`.
const missedServer = vi.hoisted(() => vi.fn())
const incorrectServer = vi.hoisted(() => vi.fn())
const submit = vi.hoisted(() => vi.fn())

vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/inspection/actions', () => ({ submitSAInspectionSP: submit }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/lib/forms/use-controlled-draft', () => ({ useControlledDraft: () => ({ restored: null, restoredAt: null, clear: () => {} }) }))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ rpc: async () => ({ data: [] }) }) }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck: vi.fn(), fetchFilingKinds: vi.fn(async () => new Set()), cachedFilingKindOff: () => false }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/reports/GuardPicker', () => ({ default: ({ onPick }: { onPick: (g: { id: string | null; name: string }) => void }) => <>
  <button type="button" onClick={() => onPick({ id: 'g1', name: 'Guard One' })}>pick guard</button>
  <button type="button" onClick={() => onPick({ id: null, name: 'Typed Name' })}>type a name</button>
</> }))
vi.mock('@/components/reports/DeviationPicker', () => ({ default: () => null }))
vi.mock('@/components/reports/RatingInput', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))

import { useGuardSoundoffHistory } from '../useGuardSoundoffHistory'
import SAInspectionSPForm from '../../mcdonalds/inspection/new/SAInspectionSPForm'

const OFFLINE = () => Promise.reject(new TypeError('Failed to fetch'))
// A request that never answers; like the real fetch it rejects only once it is aborted.
const HANG = (_guardId: string, signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))))
const reply = (status: number, body: unknown = {}, type = 'basic') => ({ status, ok: status >= 200 && status < 300, type, json: async () => body })
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })
const ok = <T,>(...data: T[]) => Promise.resolve({ ok: true as const, data })
const setup = () => renderHook(() => useGuardSoundoffHistory())
const pick = async (h: ReturnType<typeof setup>, id: string | null) => { await act(async () => { h.result.current.pick({ id }) }); await flush() }
const signals = (server: typeof missedServer) => server.mock.calls.map((call) => (call[1] as AbortSignal).aborted)

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.resetAllMocks()
  fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url, 'http://app.invalid')
    if (pathname !== '/api/sa-inspections/guard-soundoffs') throw new Error('unexpected request')
    const server = searchParams.get('kind') === 'missed' ? missedServer : incorrectServer
    const answer = await server(searchParams.get('guardId'), init.signal)
    return answer && typeof answer === 'object' && 'status' in answer ? answer : reply(200, answer)
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('useGuardSoundoffHistory', () => {
  it('a rejected load ends the loading, drops the earlier guard\'s rows and says it did not load', async () => {
    missedServer.mockReturnValueOnce(ok('A missed'))
    incorrectServer.mockReturnValueOnce(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    missedServer.mockImplementation(OFFLINE)
    incorrectServer.mockImplementation(OFFLINE)
    await pick(h, 'b')
    expect(h.result.current.missed).toEqual({ rows: [], loading: false, failure: "Couldn't load this guard's missed sound-offs. Check your connection, then try again." })
    expect(h.result.current.incorrect).toEqual({ rows: [], loading: false, failure: "Couldn't load this guard's incorrect sound-offs. Check your connection, then try again." })
  })

  it.each([
    ['the route\'s 401', reply(401)],
    ['the middleware\'s redirect to /login', reply(0, {}, 'opaqueredirect')],
  ])('signed out (%s) shows the signed-out note, not the connection message', async (_name, signedOut) => {
    missedServer.mockReturnValue(signedOut)
    incorrectServer.mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    expect(h.result.current.missed.failure).toBe(SIGNED_OUT_NOTE)
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
    // Following the redirect would read the login page as a broken answer; a cached reply would be another moment's history.
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'manual', cache: 'no-store' }))
  })

  it('picking another guard aborts the first requests, and an earlier guard\'s late answer never replaces the newer history', async () => {
    let answerA!: (v: unknown) => void
    const slowA = new Promise((resolve) => { answerA = resolve })
    missedServer.mockImplementation((id: string) => (id === 'a' ? slowA : ok('B missed')))
    incorrectServer.mockImplementation((id: string) => (id === 'a' ? slowA : ok('B incorrect')))
    const h = setup()
    await pick(h, 'a')
    await pick(h, 'b')
    expect(signals(missedServer)).toEqual([true, false])
    expect(signals(incorrectServer)).toEqual([true, false])
    await act(async () => { answerA({ ok: true, data: ['A row'] }) })
    await flush()
    expect(h.result.current.missed.rows).toEqual(['B missed'])
    expect(h.result.current.incorrect.rows).toEqual(['B incorrect'])
  })

  it('clearing the guard aborts the requests; a late answer is ignored and the loading has already ended', async () => {
    let answerA!: (v: unknown) => void
    const slowA = new Promise((resolve) => { answerA = resolve })
    missedServer.mockReturnValue(slowA)
    incorrectServer.mockReturnValue(slowA)
    const h = setup()
    await pick(h, 'a')
    await pick(h, null)
    expect([...signals(missedServer), ...signals(incorrectServer)]).toEqual([true, true])
    expect(h.result.current.missed.loading).toBe(false)
    await act(async () => { answerA({ ok: true, data: ['A row'] }) })
    await flush()
    expect(h.result.current.missed.rows).toEqual([])
  })

  it('leaving the form aborts the requests still running', async () => {
    missedServer.mockImplementation(HANG)
    incorrectServer.mockImplementation(HANG)
    const h = setup()
    await pick(h, 'a')
    h.unmount()
    expect([...signals(missedServer), ...signals(incorrectServer)]).toEqual([true, true])
  })

  it('a refused or failed read is a list that did not load, not an empty one; the other list still loads', async () => {
    missedServer.mockReturnValue(reply(403, { error: 'SA or admin access is required.' }))
    incorrectServer.mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    expect(h.result.current.missed.failure).toBe("Couldn't load this guard's missed sound-offs. Check your connection, then try again.")
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
  })

  it('a list that answered shows its rows while the other is still waiting', async () => {
    missedServer.mockImplementation(HANG)
    incorrectServer.mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    expect(h.result.current.missed.loading).toBe(true)
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
  })

  it('a lookup that never answers stops loading at 15 s and offers retry while the other list shows its rows', async () => {
    vi.useFakeTimers()
    missedServer.mockImplementationOnce(HANG).mockReturnValue(ok('A missed'))
    incorrectServer.mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    await act(async () => { await vi.advanceTimersByTimeAsync(14_999) })
    expect(h.result.current.missed.loading).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(h.result.current.missed).toEqual({ rows: [], loading: false, failure: "Couldn't load this guard's missed sound-offs. Check your connection, then try again." })
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
    await act(async () => { h.result.current.retry() })
    await flush()
    expect(h.result.current.missed).toEqual({ rows: ['A missed'], loading: false, failure: null })
  })

  it('try again reloads the same guard', async () => {
    missedServer.mockImplementationOnce(OFFLINE).mockReturnValue(ok('A missed'))
    incorrectServer.mockImplementationOnce(OFFLINE).mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    await act(async () => { h.result.current.retry() })
    await flush()
    expect(missedServer).toHaveBeenLastCalledWith('a', expect.any(AbortSignal))
    expect(h.result.current.missed).toEqual({ rows: ['A missed'], loading: false, failure: null })
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
  })

  it('try again asks only for the list that did not load, so the loaded one survives a second failure', async () => {
    missedServer.mockImplementation(OFFLINE)
    incorrectServer.mockReturnValueOnce(ok('A incorrect')).mockImplementation(OFFLINE)
    const h = setup()
    await pick(h, 'a')
    await act(async () => { h.result.current.retry() })
    await flush()
    expect(missedServer).toHaveBeenCalledTimes(2)
    expect(incorrectServer).toHaveBeenCalledTimes(1)
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
    expect(h.result.current.missed.failure).not.toBeNull()
  })

  it('a try-again answer arriving after another guard was picked is ignored', async () => {
    let answerA!: (v: unknown) => void
    const slowA = new Promise((resolve) => { answerA = resolve })
    missedServer.mockImplementationOnce(OFFLINE).mockReturnValueOnce(slowA).mockReturnValue(ok('B missed'))
    incorrectServer.mockReturnValue(ok<string>())
    const h = setup()
    await pick(h, 'a')
    await act(async () => { h.result.current.retry() })
    await pick(h, 'b')
    await act(async () => { answerA({ ok: true, data: ['A row'] }) })
    await flush()
    expect(h.result.current.missed.rows).toEqual(['B missed'])
  })
})

describe('new inspection form, history wiring (McDonald\'s)', () => {
  it('offline: both tables say they did not load, never "none", "0" or "Loading"; Try again does not file the form', async () => {
    missedServer.mockImplementation(OFFLINE)
    incorrectServer.mockImplementation(OFFLINE)
    render(<SAInspectionSPForm detachments={[]} minsSinceLast={null} todayPht="2026-11-04" userId="u1" />)
    fireEvent.click(screen.getByRole('button', { name: 'pick guard' }))
    await flush()
    expect(screen.getByText(/Couldn't load this guard's missed sound-offs/)).toBeInTheDocument()
    expect(screen.getByText(/Couldn't load this guard's incorrect sound-offs/)).toBeInTheDocument()
    expect(screen.queryByText(/Loading/)).toBeNull()
    expect(screen.queryByText(/No (missed|incorrect) sound-offs/)).toBeNull()
    expect(screen.getByText('Missed sound-offs (last 30 days)').textContent).not.toContain('· 0')
    fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0])
    await flush()
    expect(missedServer).toHaveBeenCalledTimes(2)
    expect(submit).not.toHaveBeenCalled()
  })

  it('no linked guard (none yet, or a typed name) is never shown as a clean history', async () => {
    missedServer.mockReturnValue(ok())
    incorrectServer.mockReturnValue(ok())
    render(<SAInspectionSPForm detachments={[]} minsSinceLast={null} todayPht="2026-11-04" userId="u1" />)
    const notLookedUp = () => {
      expect(screen.getByText('Pick a guard from the list to see their missed sound-offs.')).toBeInTheDocument()
      expect(screen.getByText('Pick a guard from the list to see their incorrect sound-offs.')).toBeInTheDocument()
      expect(screen.queryByText(/No (missed|incorrect) sound-offs/)).toBeNull()
      expect(screen.getByText('Missed sound-offs (last 30 days)').textContent).not.toContain('· 0')
    }
    notLookedUp()
    fireEvent.click(screen.getByRole('button', { name: 'pick guard' }))
    await flush()
    expect(screen.getByText('No missed sound-offs in the last 30 days.')).toBeInTheDocument()   // a linked guard with none still says so
    fireEvent.click(screen.getByRole('button', { name: 'type a name' }))
    notLookedUp()
  })
})
