import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

// The address step of RenewalSubmitDialog (F4b): a failed load blocks submit with Retry, the answer reveals prefilled inputs, and a loader reply for a
// guard the dialog has moved off is ignored (never shown as the new target's address).
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ storage: { from: () => ({ upload: vi.fn(async () => ({ error: null })), remove: vi.fn(async () => ({ error: null })) }) } }) }))
vi.mock('@/lib/employees/document-types', () => ({ listDocumentTypes: () => Promise.resolve([]) }))
vi.mock('@/app/dashboard/supervisors-portal/expiring-files/actions', () => ({ submitDoc201Renewal: vi.fn(), loadRenewalAddress: vi.fn() }))

import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import RenewalSubmitDialog, { type RenewalAddressLoadFn, type RenewalSubmitFn } from '../RenewalSubmitDialog'

const target = (guardId: string, docKey: 'nbi_clearance' | 'neuro_psych' = 'nbi_clearance') => ({ guardId, guardName: guardId, docKey, currentExpiry: null })
const submit = vi.fn() as unknown as RenewalSubmitFn
const submitBtn = () => screen.getByRole('button', { name: /Submit for verification|Uploading…|Submitting…/ }) as HTMLButtonElement
const ADDR = { street: '1 Sample St', barangay: null, city: 'Sample City', province: null }

describe('RenewalSubmitDialog address step', () => {
  it('a failed address load shows Retry and the question is not offered (submit can never go blind); Retry loads it', async () => {
    const load = vi.fn<RenewalAddressLoadFn>()
      .mockResolvedValueOnce({ error: 'x' })
      .mockResolvedValueOnce({ ok: true, data: { address: ADDR, snapshot: 's1' } })
    render(<RenewalSubmitDialog target={target('g-1')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText('Does the new document show this address?')).toBeNull()
    expect((screen.getByRole('button', { name: /Submit for verification/ }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Does the new document show this address?')).toBeTruthy()
    expect(screen.getByTestId('address-on-file').textContent).toContain('1 Sample St')
  })

  it('"No, it\'s different" shows four inputs prefilled from the address on file; a non-address document never calls the loader', async () => {
    const load = vi.fn<RenewalAddressLoadFn>().mockResolvedValue({ ok: true, data: { address: ADDR, snapshot: 's1' } })
    const { rerender } = render(<RenewalSubmitDialog target={target('g-1')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'No, it’s different' }))
    expect((screen.getByLabelText(/^Street/) as HTMLInputElement).value).toBe('1 Sample St')
    expect((screen.getByLabelText(/^City/) as HTMLInputElement).value).toBe('Sample City')
    load.mockClear()
    rerender(<RenewalSubmitDialog target={target('g-1', 'neuro_psych')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    await waitFor(() => expect(screen.queryByTestId('renewal-address')).toBeNull())
    expect(load).not.toHaveBeenCalled()
  })

  it('a late reply for the previous guard is ignored (the new guard never sees, or answers against, the old guard\'s address)', async () => {
    let releaseOld: (v: Awaited<ReturnType<RenewalAddressLoadFn>>) => void = () => {}
    const load = vi.fn<RenewalAddressLoadFn>((id) => (id === 'g-old'
      ? new Promise((res) => { releaseOld = res })
      : Promise.resolve({ ok: true, data: { address: { ...ADDR, street: '2 New Guard St' }, snapshot: 's-new' } })))
    const { rerender } = render(<RenewalSubmitDialog target={target('g-old')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    rerender(<RenewalSubmitDialog target={target('g-new')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    await screen.findByText(/2 New Guard St/)
    await act(async () => { releaseOld({ ok: true, data: { address: { ...ADDR, street: '9 Old Guard St' }, snapshot: 's-old' } }) })
    expect(screen.getByTestId('address-on-file').textContent).toContain('2 New Guard St')
    expect(screen.queryByText(/9 Old Guard St/)).toBeNull()
  })
  it('submit stays disabled with a file and a date until the address question is answered (and, for "different", a city is entered)', async () => {
    const load = vi.fn<RenewalAddressLoadFn>().mockResolvedValue({ ok: true, data: { address: { ...ADDR, city: null }, snapshot: 's1', cities: ['Alpha City', 'Beta City'] } })
    const { container } = render(<RenewalSubmitDialog target={target('g-1')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    fireEvent.change(container.ownerDocument.querySelectorAll('input[type="file"]')[1], { target: { files: [new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })] } })
    fireEvent.change(await screen.findByLabelText('New expiry date'), { target: { value: addDaysPHT(todayPHT(), 200) } })
    await screen.findByText('scan.pdf')
    await screen.findByText('Does the new document show this address?')
    expect(submitBtn().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
    expect(submitBtn().disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'No, it’s different' }))
    expect(submitBtn().disabled).toBe(true) // the city is empty
    // the managed cities are offered as suggestions on the city input; typing a free-text city is still accepted
    expect(Array.from(container.ownerDocument.querySelectorAll('#renewal-city-options option')).map((o) => (o as HTMLOptionElement).value)).toEqual(['Alpha City', 'Beta City'])
    expect(screen.getByLabelText(/^City/).getAttribute('list')).toBe('renewal-city-options')
    fireEvent.change(screen.getByLabelText(/^City/), { target: { value: 'Somewhere Else' } })
    expect(submitBtn().disabled).toBe(false)
  })

  async function fillFileAndDate(container: HTMLElement) {
    fireEvent.change(container.ownerDocument.querySelectorAll('input[type="file"]')[1], { target: { files: [new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })] } })
    fireEvent.change(await screen.findByLabelText('New expiry date'), { target: { value: addDaysPHT(todayPHT(), 200) } })
    await screen.findByText('scan.pdf')
  }

  it('tapping the selected "No, it\'s different" again keeps the street the user typed (it must not reset to the old address and file that as the proposal)', async () => {
    const load = vi.fn<RenewalAddressLoadFn>().mockResolvedValue({ ok: true, data: { address: ADDR, snapshot: 's1' } })
    render(<RenewalSubmitDialog target={target('g-1')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'No, it’s different' }))
    fireEvent.change(screen.getByLabelText(/^Street/), { target: { value: '77 Typed Ave' } })
    fireEvent.click(screen.getByRole('button', { name: 'No, it’s different' }))
    expect((screen.getByLabelText(/^Street/) as HTMLInputElement).value).toBe('77 Typed Ave')
  })

  it('with nothing on file "Yes" cannot be chosen (the server always refuses it, after the whole scan was uploaded); a proposal still can', async () => {
    const load = vi.fn<RenewalAddressLoadFn>().mockResolvedValue({ ok: true, data: { address: null, snapshot: 's0' } })
    const { container } = render(<RenewalSubmitDialog target={target('g-1')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    await fillFileAndDate(container)
    expect(await screen.findByText('No address on file')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Yes' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'No, it’s different' }))
    expect(submitBtn().disabled).toBe(true) // the city is empty
    fireEvent.change(screen.getByLabelText(/^City/), { target: { value: 'Somewhere Else' } })
    expect(submitBtn().disabled).toBe(false)
  })

  it('"No, it\'s different" with the prefilled address untouched keeps Submit disabled until a field really changes (the server refuses an identical proposal)', async () => {
    const load = vi.fn<RenewalAddressLoadFn>().mockResolvedValue({ ok: true, data: { address: ADDR, snapshot: 's1' } })
    const { container } = render(<RenewalSubmitDialog target={target('g-1')} onClose={vi.fn()} actions={{ submit, loadAddress: load }} />)
    await fillFileAndDate(container)
    fireEvent.click(await screen.findByRole('button', { name: 'No, it’s different' }))
    expect(submitBtn().disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/^Street/), { target: { value: '2 Other St' } })
    expect(submitBtn().disabled).toBe(false)
  })

  it('a changed-address refusal that carries the keep-scan flags (a twin submit owns the scan) still shows the fresh address and asks again, with no "may already be submitted" note', async () => {
    const load = vi.fn<RenewalAddressLoadFn>().mockResolvedValue({ ok: true, data: { address: ADDR, snapshot: 's1' } })
    const submitStale = vi.fn(async () => ({
      error: 'The address on file changed while you were filling this in. Check it again and answer once more.',
      code: 'address_changed' as const, submissionMayExist: true as const, scanInUse: true as const,
      freshAddress: { address: { ...ADDR, street: '9 Fresh St' }, snapshot: 's2' },
    })) as unknown as RenewalSubmitFn
    const { container } = render(<RenewalSubmitDialog target={target('g-1')} onClose={vi.fn()} actions={{ submit: submitStale, loadAddress: load }} />)
    await fillFileAndDate(container)
    fireEvent.click(await screen.findByRole('button', { name: 'Yes' }))
    fireEvent.click(submitBtn())
    await screen.findByText(/9 Fresh St/)
    expect(screen.queryByText(/may already be submitted/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Yes' }).getAttribute('aria-pressed')).toBe('false')
  })
})
