import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'

// #1693 client half: the form reports `license_touched` and repaints the licence field from a result's baseline.
// The action is a scripted fake: each call records the licence fields it was sent and returns the next scripted result
// (optionally held open, to type while a save is in flight).
type Result = { ok?: true; error?: string; licenseBaseline?: string | null; licenseChangedElsewhere?: true }
const h = vi.hoisted(() => ({
  sent: [] as { target: string; original: string; touched: string | null }[],
  results: [] as unknown[],
  gate: { current: null as null | Promise<void> },
}))

vi.mock('../supervisor-profile-actions', () => ({
  upsertSupervisorProfile: async (_employeeId: string, _prev: unknown, fd: FormData) => {
    h.sent.push({
      target: String(fd.get('license_expiry_date') ?? ''),
      original: String(fd.get('license_expiry_date_original') ?? ''),
      touched: fd.has('license_touched') ? String(fd.get('license_touched')) : null,
    })
    if (h.gate.current) await h.gate.current
    return h.results.shift() as Result
  },
}))
vi.mock('@/app/dashboard/supervisors-portal/roster/CollapsibleSection', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import SupervisorProfileTab from '../SupervisorProfileTab'

const A = '2026-03-01'
const B = '2031-03-01'
const C = '2032-06-01'
const MOVED = '2030-01-01'

function tab(licenseExpiryDate: string | null) {
  return (
    <SupervisorProfileTab
      employeeId="emp-1" licenseExpiryDate={licenseExpiryDate} profile={null} detachmentId={null}
      showScreening={false} canEdit today="2026-11-05"
    />
  )
}
const field = () => document.querySelector('input[name="license_expiry_date"]') as HTMLInputElement
const original = () => (document.querySelector('input[name="license_expiry_date_original"]') as HTMLInputElement).value
const touchedField = () => (document.querySelector('input[name="license_touched"]') as HTMLInputElement | null)?.value
const submit = () => fireEvent.submit(document.querySelector('form')!)

beforeEach(() => { h.sent.length = 0; h.results.length = 0; h.gate.current = null })
afterEach(cleanup)

describe('license_touched', () => {
  it('is 0 on a fresh form and 1 after the date input is edited', () => {
    render(tab(A))
    expect(touchedField()).toBe('0')
    fireEvent.change(field(), { target: { value: B } })
    expect(touchedField()).toBe('1')
  })

  it('submits what the form shows', async () => {
    h.results.push({ ok: true, licenseBaseline: A })
    render(tab(A))
    submit()
    await waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]).toEqual({ target: A, original: A, touched: '0' })
  })

  it('resets after a result whose baseline the input shows; the next save is untouched again', async () => {
    h.results.push({ ok: true, licenseBaseline: B }, { ok: true, licenseBaseline: B })
    render(tab(A))
    fireEvent.change(field(), { target: { value: B } })
    submit()
    await waitFor(() => expect(touchedField()).toBe('0'))
    expect(original()).toBe(B)
    submit()
    await waitFor(() => expect(h.sent).toHaveLength(2))
    expect(h.sent[1]).toEqual({ target: B, original: B, touched: '0' })
  })

  it('stays 1 after an uncertain outcome (no baseline), so retyping the old value still takes the compare-and-swap path', async () => {
    h.results.push({ error: 'Could not confirm the License Expiry save — it may already be saved.' })
    render(tab(A))
    fireEvent.change(field(), { target: { value: B } })
    submit()
    await waitFor(() => expect(screen.getByText(/may already be saved/)).toBeTruthy())
    expect(touchedField()).toBe('1')
    fireEvent.change(field(), { target: { value: A } })
    expect(touchedField()).toBe('1')
  })

  it('stays 1 when the user retypes while the save is in flight (the input does not equal the new baseline)', async () => {
    let release!: () => void
    h.gate.current = new Promise<void>((r) => { release = r })
    h.results.push({ ok: true, licenseBaseline: B })
    render(tab(A))
    fireEvent.change(field(), { target: { value: B } })
    submit()
    await waitFor(() => expect(h.sent).toHaveLength(1))
    fireEvent.change(field(), { target: { value: C } }) // typed while pending: the form is still editable
    await act(async () => { release() })
    await waitFor(() => expect(original()).toBe(B))
    expect(touchedField()).toBe('1')
    expect(field().value).toBe(C)
  })
})

describe('the licence moved elsewhere (untouched save)', () => {
  it('repaints the date input with the on-file value, advances the baseline and shows a notice', async () => {
    h.results.push({ ok: true, licenseBaseline: MOVED, licenseChangedElsewhere: true })
    render(tab(A))
    submit()
    await waitFor(() => expect(original()).toBe(MOVED))
    expect(field().value).toBe(MOVED)
    expect(touchedField()).toBe('0')
    const notice = screen.getByRole('status')
    expect(notice.textContent).toMatch(/The licence expiry was changed elsewhere — it now shows/)
    expect(notice.querySelector('time')?.getAttribute('datetime')).toBe(MOVED)
  })

  it('a licence cleared elsewhere repaints an empty input and says so', async () => {
    h.results.push({ ok: true, licenseBaseline: null, licenseChangedElsewhere: true })
    render(tab(A))
    submit()
    await waitFor(() => expect(original()).toBe(''))
    expect(field().value).toBe('')
    expect(screen.getByRole('status').textContent).toMatch(/changed elsewhere/)
  })

  it('does not overwrite a value typed while the save was in flight; the notice still shows', async () => {
    let release!: () => void
    h.gate.current = new Promise<void>((r) => { release = r })
    h.results.push({ ok: true, licenseBaseline: MOVED, licenseChangedElsewhere: true })
    render(tab(A))
    submit()
    await waitFor(() => expect(h.sent).toHaveLength(1))
    fireEvent.change(field(), { target: { value: C } })
    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
    // R1-B1: the externally read date is NOT adopted as the baseline while a typed value is in flight; the original
    // stays frozen at A so the next save refuses instead of overwriting the other user's change.
    expect(original()).toBe(A)
    expect(field().value).toBe(C)
    expect(touchedField()).toBe('1')
    const notice = screen.getByRole('status')
    expect(notice.textContent).toMatch(/was changed elsewhere to/)
    expect(notice.textContent).toMatch(/your typed date was kept and will need a refresh to save/)
    expect(notice.textContent).not.toMatch(/it now shows/)
    expect(notice.querySelector('time')?.getAttribute('datetime')).toBe(MOVED)
  })

  it('A, external B, trainings-only save pending, user types C, result B arrives: the NEXT save sends original A (not B)', async () => {
    let release!: () => void
    h.gate.current = new Promise<void>((r) => { release = r })
    h.results.push(
      { ok: true, licenseBaseline: B, licenseChangedElsewhere: true },
      { error: 'The licence expiry changed since you opened this page. Refresh and try again.' },
    )
    render(tab(A))
    submit()
    await waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]).toEqual({ target: A, original: A, touched: '0' })
    fireEvent.change(field(), { target: { value: C } })
    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
    h.gate.current = null
    submit()
    await waitFor(() => expect(h.sent).toHaveLength(2))
    expect(h.sent[1]).toEqual({ target: C, original: A, touched: '1' })
    await waitFor(() => expect(screen.getByText(/Refresh and try again/)).toBeTruthy())
    expect(original()).toBe(A)
  })

  it('an untouched field still adopts and repaints the externally read date, with the ordinary notice', async () => {
    h.results.push({ ok: true, licenseBaseline: B, licenseChangedElsewhere: true }, { ok: true, licenseBaseline: B })
    render(tab(A))
    submit()
    await waitFor(() => expect(original()).toBe(B))
    expect(field().value).toBe(B)
    expect(touchedField()).toBe('0')
    expect(screen.getByRole('status').textContent).toMatch(/it now shows/)
    submit()
    await waitFor(() => expect(h.sent).toHaveLength(2))
    expect(h.sent[1]).toEqual({ target: B, original: B, touched: '0' })
  })

  it('a typed value equal to the externally read date is adopted (nothing to lose), ordinary notice', async () => {
    let release!: () => void
    h.gate.current = new Promise<void>((r) => { release = r })
    h.results.push({ ok: true, licenseBaseline: B, licenseChangedElsewhere: true })
    render(tab(A))
    submit()
    await waitFor(() => expect(h.sent).toHaveLength(1))
    fireEvent.change(field(), { target: { value: B } })
    await act(async () => { release() })
    await waitFor(() => expect(original()).toBe(B))
    expect(touchedField()).toBe('0')
    expect(screen.getByRole('status').textContent).toMatch(/it now shows/)
  })

  it('no notice on an ordinary success', async () => {
    h.results.push({ ok: true, licenseBaseline: A })
    render(tab(A))
    submit()
    await waitFor(() => expect(screen.getByText('Saved.')).toBeTruthy())
    expect(screen.queryByRole('status')).toBeNull()
  })
})
