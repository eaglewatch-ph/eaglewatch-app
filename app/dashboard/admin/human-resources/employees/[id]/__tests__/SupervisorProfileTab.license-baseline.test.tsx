import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

// The licence field's frozen original (the compare-and-swap baseline the form submits). The action is a stateful fake
// that enforces the same rule as doc201_manual_license_write (no-op when stored = target, refusal when stored differs
// from the submitted original), so "both saves succeed" is checked against real outcomes, not call counts.
const h = vi.hoisted(() => ({
  stored: { current: null as string | null },
  submitted: [] as { target: string; original: string }[],
  profileFails: { current: false },
}))

vi.mock('../supervisor-profile-actions', () => ({
  upsertSupervisorProfile: async (_employeeId: string, _prev: unknown, fd: FormData) => {
    const target = String(fd.get('license_expiry_date') ?? '')
    const original = String(fd.get('license_expiry_date_original') ?? '')
    h.submitted.push({ target, original })
    const tgt = target || null
    if (tgt !== h.stored.current) {
      if ((original || null) !== h.stored.current) return { error: 'The licence expiry changed since you opened this page. Refresh and try again.' }
      h.stored.current = tgt
    }
    if (h.profileFails.current) return { error: 'Could not save the supervisor profile — try again.', licenseBaseline: h.stored.current }
    return { ok: true as const, licenseBaseline: h.stored.current }
  },
}))
vi.mock('@/app/dashboard/supervisors-portal/roster/CollapsibleSection', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import SupervisorProfileTab from '../SupervisorProfileTab'

const A = '2026-03-01'
const B = '2031-03-01'
const C = '2032-06-01'

function tab(licenseExpiryDate: string | null) {
  return (
    <SupervisorProfileTab
      employeeId="emp-1" licenseExpiryDate={licenseExpiryDate} profile={null} detachmentId={null}
      showScreening={false} canEdit today="2026-11-05"
    />
  )
}
const original = () => (document.querySelector('input[name="license_expiry_date_original"]') as HTMLInputElement).value
const field = () => document.querySelector('input[name="license_expiry_date"]') as HTMLInputElement
const submit = () => fireEvent.submit(document.querySelector('form')!)

beforeEach(() => { h.stored.current = A; h.submitted.length = 0; h.profileFails.current = false })
afterEach(cleanup)

describe('frozen original', () => {
  it('starts as the mounted value and never follows a changed prop', () => {
    const { rerender } = render(tab(A))
    expect(original()).toBe(A)
    rerender(tab(B)) // a server refresh brought a newer licence while the user was typing
    expect(original()).toBe(A)
  })

  it('a NULL licence mounts an empty baseline', () => {
    h.stored.current = null
    render(tab(null))
    expect(original()).toBe('')
  })

  it('does not move when the user edits the field', () => {
    render(tab(A))
    fireEvent.change(field(), { target: { value: B } })
    expect(original()).toBe(A)
  })
})

describe('advancing from the action result', () => {
  it('two consecutive saves without a reload (A to B, then B to C) both succeed', async () => {
    render(tab(A))
    fireEvent.change(field(), { target: { value: B } })
    submit()
    await waitFor(() => expect(original()).toBe(B))
    expect(h.stored.current).toBe(B)
    fireEvent.change(field(), { target: { value: C } })
    submit()
    await waitFor(() => expect(original()).toBe(C))
    expect(h.stored.current).toBe(C)
    expect(h.submitted).toEqual([{ target: B, original: A }, { target: C, original: B }])
    expect(screen.queryByText(/changed since you opened/)).toBeNull()
  })

  it('a partial failure (profile write failed after the licence was written) advances the baseline, so the retry to A goes through under the CAS', async () => {
    h.profileFails.current = true
    render(tab(A))
    fireEvent.change(field(), { target: { value: B } })
    submit()
    await screen.findByText('Could not save the supervisor profile — try again.')
    expect(h.stored.current).toBe(B)
    expect(original()).toBe(B)
    expect(field().value).toBe(B) // the typed field is kept

    h.profileFails.current = false
    fireEvent.change(field(), { target: { value: A } })
    submit()
    await waitFor(() => expect(screen.queryByText('Could not save the supervisor profile — try again.')).toBeNull())
    expect(h.stored.current).toBe(A)
    expect(h.submitted[1]).toEqual({ target: A, original: B })
  })

  it('a refused save (the licence moved elsewhere) leaves the baseline alone', async () => {
    render(tab(A))
    h.stored.current = '2030-01-01' // an import landed
    fireEvent.change(field(), { target: { value: B } })
    submit()
    await screen.findByText(/changed since you opened this page/)
    expect(original()).toBe(A)
    expect(h.stored.current).toBe('2030-01-01')
  })

  it('clearing the field and saving advances to an empty baseline', async () => {
    render(tab(A))
    fireEvent.change(field(), { target: { value: '' } })
    submit()
    await waitFor(() => expect(h.stored.current).toBeNull())
    await waitFor(() => expect(original()).toBe(''))
  })
})
