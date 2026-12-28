import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

// The last-30-days sound-off history on the two new-inspection forms (issue 402): offline, a late answer and an
// `{ error }` answer must never read as "Loading" for ever, as another guard's record, or as "none".
const missedAction = vi.hoisted(() => vi.fn())
const incorrectAction = vi.hoisted(() => vi.fn())
const submit = vi.hoisted(() => vi.fn())

vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/inspection/actions', () => ({ submitSAInspectionSP: submit, getGuardSoundoffNoncompliance: missedAction, getGuardIncorrectSoundoffs: incorrectAction }))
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
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const ok = <T,>(...data: T[]) => Promise.resolve({ ok: true as const, data })
const setup = () => renderHook(() => useGuardSoundoffHistory<string, string>(missedAction, incorrectAction))
const pick = async (h: ReturnType<typeof setup>, id: string | null) => { await act(async () => { h.result.current.pick({ id }) }); await flush() }

beforeEach(() => { vi.resetAllMocks() })

describe('useGuardSoundoffHistory', () => {
  it('a rejected load ends the loading, drops the earlier guard\'s rows and says it did not load', async () => {
    missedAction.mockReturnValueOnce(ok('A missed'))
    incorrectAction.mockReturnValueOnce(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    missedAction.mockImplementation(OFFLINE)
    incorrectAction.mockImplementation(OFFLINE)
    await pick(h, 'b')
    expect(h.result.current.missed).toEqual({ rows: [], loading: false, failure: "Couldn't load this guard's missed sound-offs. Check your connection, then try again." })
    expect(h.result.current.incorrect).toEqual({ rows: [], loading: false, failure: "Couldn't load this guard's incorrect sound-offs. Check your connection, then try again." })
  })

  it('a signed-out rejection shows the signed-out note, not the connection message', async () => {
    missedAction.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    incorrectAction.mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    expect(h.result.current.missed.failure).toBe(SIGNED_OUT_NOTE)
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
  })

  it('an earlier guard\'s late answer never replaces the newer guard\'s history', async () => {
    let answerA!: (v: unknown) => void
    const slowA = new Promise((resolve) => { answerA = resolve })
    missedAction.mockImplementation((id: string) => (id === 'a' ? slowA : ok('B missed')))
    incorrectAction.mockImplementation((id: string) => (id === 'a' ? slowA : ok('B incorrect')))
    const h = setup()
    await pick(h, 'a')
    await pick(h, 'b')
    await act(async () => { answerA({ ok: true, data: ['A row'] }) })
    expect(h.result.current.missed.rows).toEqual(['B missed'])
    expect(h.result.current.incorrect.rows).toEqual(['B incorrect'])
  })

  it('an answer arriving after the guard was cleared is ignored and the loading has already ended', async () => {
    let answerA!: (v: unknown) => void
    const slowA = new Promise((resolve) => { answerA = resolve })
    missedAction.mockReturnValue(slowA)
    incorrectAction.mockReturnValue(slowA)
    const h = setup()
    await pick(h, 'a')
    await pick(h, null)
    expect(h.result.current.missed.loading).toBe(false)
    await act(async () => { answerA({ ok: true, data: ['A row'] }) })
    expect(h.result.current.missed.rows).toEqual([])
  })

  it('an { error } answer is a list that did not load, not an empty one; the other list still loads', async () => {
    missedAction.mockResolvedValue({ error: 'SA or admin access is required.' })
    incorrectAction.mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    expect(h.result.current.missed.failure).toBe("Couldn't load this guard's missed sound-offs. Check your connection, then try again.")
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
  })

  it('a list that answered shows its rows while the other is still waiting', async () => {
    missedAction.mockReturnValue(new Promise(() => {}))
    incorrectAction.mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    expect(h.result.current.missed.loading).toBe(true)
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
  })

  it('try again reloads the same guard', async () => {
    missedAction.mockImplementationOnce(OFFLINE).mockReturnValue(ok('A missed'))
    incorrectAction.mockImplementationOnce(OFFLINE).mockReturnValue(ok('A incorrect'))
    const h = setup()
    await pick(h, 'a')
    await act(async () => { h.result.current.retry() })
    await flush()
    expect(missedAction).toHaveBeenLastCalledWith('a')
    expect(h.result.current.missed).toEqual({ rows: ['A missed'], loading: false, failure: null })
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
  })

  it('try again asks only for the list that did not load, so the loaded one survives a second failure', async () => {
    missedAction.mockImplementation(OFFLINE)
    incorrectAction.mockReturnValueOnce(ok('A incorrect')).mockImplementation(OFFLINE)
    const h = setup()
    await pick(h, 'a')
    await act(async () => { h.result.current.retry() })
    await flush()
    expect(missedAction).toHaveBeenCalledTimes(2)
    expect(incorrectAction).toHaveBeenCalledTimes(1)
    expect(h.result.current.incorrect).toEqual({ rows: ['A incorrect'], loading: false, failure: null })
    expect(h.result.current.missed.failure).not.toBeNull()
  })

  it('a try-again answer arriving after another guard was picked is ignored', async () => {
    let answerA!: (v: unknown) => void
    const slowA = new Promise((resolve) => { answerA = resolve })
    missedAction.mockImplementationOnce(OFFLINE).mockReturnValueOnce(slowA).mockReturnValue(ok('B missed'))
    incorrectAction.mockReturnValue(ok<string>())
    const h = setup()
    await pick(h, 'a')
    await act(async () => { h.result.current.retry() })
    await pick(h, 'b')
    await act(async () => { answerA({ ok: true, data: ['A row'] }) })
    expect(h.result.current.missed.rows).toEqual(['B missed'])
  })
})

describe('new inspection form, history wiring (McDonald\'s)', () => {
  it('offline: both tables say they did not load, never "none", "0" or "Loading"; Try again does not file the form', async () => {
    missedAction.mockImplementation(OFFLINE)
    incorrectAction.mockImplementation(OFFLINE)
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
    expect(missedAction).toHaveBeenCalledTimes(2)
    expect(submit).not.toHaveBeenCalled()
  })

  it('no linked guard (none yet, or a typed name) is never shown as a clean history', async () => {
    missedAction.mockReturnValue(ok())
    incorrectAction.mockReturnValue(ok())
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
