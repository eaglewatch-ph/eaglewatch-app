import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// The hard-copy choice of RenewalSubmitDialog (plan R9-1): opt-in by the `hardCopy` prop (server PHT day), supervisor = three options,
// guard = two; the date defaults to today + 7, is bounded today..today + 30 from the PROP (never the clock), and travels in the submit input.
const { refresh, upload, remove, submit } = vi.hoisted(() => ({ refresh: vi.fn(), upload: vi.fn(), remove: vi.fn(), submit: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ storage: { from: () => ({ upload, remove }) } }) }))
vi.mock('@/lib/employees/document-types', () => ({ listDocumentTypes: () => Promise.resolve([]) }))
vi.mock('@/app/dashboard/supervisors-portal/expiring-files/actions', () => ({ submitDoc201Renewal: vi.fn(), loadRenewalAddress: vi.fn() }))

import RenewalSubmitDialog, { type RenewalSubmitFn } from '../RenewalSubmitDialog'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

const TARGET = { guardId: 'g-1', guardName: 'Juan Dela Cruz', docKey: 'neuro_psych' as const, currentExpiry: null }
const TODAY = '2026-11-09'
const submitBtn = () => screen.getByRole('button', { name: /Submit for verification|Uploading…|Submitting…/ })

async function open(hardCopy?: { audience: 'supervisor' | 'guard'; today: string }) {
  const { container } = render(
    <RenewalSubmitDialog target={TARGET} onClose={vi.fn()} actions={{ submit: submit as unknown as RenewalSubmitFn, loadAddress: vi.fn() }} hardCopy={hardCopy} />,
  )
  const file = new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })
  fireEvent.change(container.ownerDocument.querySelectorAll('input[type="file"]')[1], { target: { files: [file] } })
  fireEvent.change(await screen.findByLabelText('New expiry date'), { target: { value: addDaysPHT(todayPHT(), 200) } })
  await screen.findByText('scan.pdf')
}

beforeEach(() => {
  vi.resetAllMocks()
  upload.mockResolvedValue({ error: null })
  remove.mockResolvedValue({ error: null })
  submit.mockResolvedValue({ ok: true, submissionId: 'sub-1' })
})

describe('RenewalSubmitDialog hard copy', () => {
  it('no hardCopy prop: no section and no field in the submit input', async () => {
    await open()
    expect(screen.queryByText('Hard copy')).toBeNull()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    fireEvent.click(submitBtn())
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect('hardCopy' in submit.mock.calls[0][0]).toBe(false)
  })

  it('supervisor: three options; "none" (the default) sends nothing', async () => {
    await open({ audience: 'supervisor', today: TODAY })
    expect(screen.getByLabelText('No hard copy to follow')).toBeChecked()
    expect(screen.getByLabelText('Guard will pass the original by')).toBeInTheDocument()
    expect(screen.getByLabelText("Original collected — I'll hand it to HR by")).toBeInTheDocument()
    expect(screen.queryByLabelText('Hand-in date')).toBeNull()
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    fireEvent.click(submitBtn())
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect('hardCopy' in submit.mock.calls[0][0]).toBe(false)
  })

  it('guard will pass: date defaults to the PROP day + 7, bounded to + 30, and travels in the input', async () => {
    await open({ audience: 'supervisor', today: TODAY })
    fireEvent.click(screen.getByLabelText('Guard will pass the original by'))
    const date = screen.getByLabelText('Hand-in date') as HTMLInputElement
    expect(date.value).toBe('2026-11-16')
    expect(date.min).toBe('2026-11-09')
    expect(date.max).toBe('2026-12-09')
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    fireEvent.click(submitBtn())
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(submit.mock.calls[0][0].hardCopy).toEqual({ kind: 'guard_will_pass', promisedBy: '2026-11-16' })
  })

  it('original collected keeps a typed date when switching and sends kind collected', async () => {
    await open({ audience: 'supervisor', today: TODAY })
    fireEvent.click(screen.getByLabelText('Guard will pass the original by'))
    fireEvent.change(screen.getByLabelText('Hand-in date'), { target: { value: '2026-11-12' } })
    fireEvent.click(screen.getByLabelText("Original collected — I'll hand it to HR by"))
    expect((screen.getByLabelText('Hand-in date') as HTMLInputElement).value).toBe('2026-11-12')
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    fireEvent.click(submitBtn())
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(submit.mock.calls[0][0].hardCopy).toEqual({ kind: 'collected', promisedBy: '2026-11-12' })
  })

  it('a date outside today..today+30 blocks the submit with a fixed sentence', async () => {
    await open({ audience: 'supervisor', today: TODAY })
    fireEvent.click(screen.getByLabelText('Guard will pass the original by'))
    fireEvent.change(screen.getByLabelText('Hand-in date'), { target: { value: '2026-12-10' } })
    expect(screen.getByRole('alert')).toHaveTextContent('The hand-in date can be at most 30 days from today.')
    expect(submitBtn()).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Hand-in date'), { target: { value: '2026-11-08' } })
    expect(screen.getByRole('alert')).toHaveTextContent('The hand-in date cannot be in the past.')
    expect(submitBtn()).toBeDisabled()
  })

  it("guard: only \"I'll bring the original by\" — no collected option", async () => {
    await open({ audience: 'guard', today: TODAY })
    expect(screen.getByLabelText("I'll bring the original by")).toBeInTheDocument()
    expect(screen.queryByLabelText(/Original collected/)).toBeNull()
    expect(screen.queryByLabelText('Guard will pass the original by')).toBeNull()
    fireEvent.click(screen.getByLabelText("I'll bring the original by"))
    await waitFor(() => expect(submitBtn()).toBeEnabled())
    fireEvent.click(submitBtn())
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(submit.mock.calls[0][0].hardCopy).toEqual({ kind: 'guard_will_pass', promisedBy: '2026-11-16' })
  })
})
