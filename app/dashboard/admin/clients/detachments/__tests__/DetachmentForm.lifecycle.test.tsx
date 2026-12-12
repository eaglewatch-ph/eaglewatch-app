import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import type { DetachmentFormState } from '@/lib/detachments/lifecycle-form'
import type { Detachment } from '@/types/master-lists'

const TODAY = '2026-10-07'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), usePathname: () => '/dashboard/admin/clients/detachments/det-1', useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
vi.mock('../similar-name-actions', () => ({ findSimilarDetachmentNames: vi.fn(async () => []) }))

import DetachmentForm from '../DetachmentForm'

const perms = { canCreate: false, canEdit: false, canDelete: false } as never

function setup(dv: Partial<Detachment>, action = vi.fn(async (): Promise<DetachmentFormState> => ({ ok: true }))) {
  const utils = render(
    <DetachmentForm action={action} clients={[]} batches={[]} cityOptions={[]} cityPerms={perms} cityDegraded={false}
      uniformTypeOptions={[]} uniformTypePerms={perms} uniformTypeDegraded={false} userId="u1"
      defaultValues={{ id: 'd1', name: 'Alpha', area: 'NCR', city: 'Manila', ...dv } as Partial<Detachment>} />,
  )
  const hidden = (n: string) => (utils.container.querySelector(`input[name="${n}"]`) as HTMLInputElement | null)?.value
  const submit = async () => { await act(async () => { fireEvent.submit(utils.container.querySelector('form')!) }) }
  return { ...utils, action, hidden, submit }
}
const status = () => screen.getByDisplayValue('Terminated') as HTMLSelectElement
const select = (v: string) => fireEvent.change(document.querySelector('select[name="status"]')!, { target: { value: v } })

beforeEach(() => vi.clearAllMocks())

describe('DetachmentForm: termination date field', () => {
  it('is hidden for an active store and appears (required, capped at today) when Terminated is picked', () => {
    setup({ status: 'operational' })
    expect(screen.queryByLabelText('Termination date')).toBeNull()
    select('terminated')
    const input = screen.getByLabelText('Termination date') as HTMLInputElement
    expect(input.required).toBe(true)
    expect(input.max).toBe(TODAY)
    expect(screen.queryByText(/No termination date recorded/)).toBeNull()
    select('single_post')
    expect(screen.queryByLabelText('Termination date')).toBeNull()
  })

  it('legacy undated terminated store: field optional, with the amber nudge', () => {
    setup({ status: 'terminated', end_date: null })
    const input = screen.getByLabelText('Termination date') as HTMLInputElement
    expect(input.required).toBe(false)
    expect(screen.getByText(/No termination date recorded/)).toBeTruthy()
    expect(status().value).toBe('terminated')
  })

  it('legacy store whose stored date is after today: no browser max (an unrelated save must not be blocked); a normal one stays capped', () => {
    setup({ status: 'terminated', end_date: '2026-12-01' })
    expect((screen.getByLabelText('Termination date') as HTMLInputElement).max).toBe('')
    cleanup()
    setup({ status: 'terminated', end_date: '2026-09-01' })
    expect((screen.getByLabelText('Termination date') as HTMLInputElement).max).toBe(TODAY)
  })

  it('dated terminated store: field required and prefilled', () => {
    setup({ status: 'terminated', end_date: '2026-09-01' })
    const input = screen.getByLabelText('Termination date') as HTMLInputElement
    expect(input.required).toBe(true)
    expect(input.value).toBe('2026-09-01')
  })
})

describe('DetachmentForm: reactivating a dated store', () => {
  it('asks mistake vs reopened inline; reopened shows a bounded date', () => {
    setup({ status: 'terminated', end_date: '2026-09-01' })
    expect(screen.queryByLabelText('Reopened on')).toBeNull()
    select('operational')
    const mistake = screen.getByLabelText(/The termination was a mistake/) as HTMLInputElement
    const reopened = screen.getByLabelText(/The store reopened/) as HTMLInputElement
    expect([mistake.name, mistake.value, mistake.required]).toEqual(['reopen', 'mistake', true])
    expect([reopened.name, reopened.value]).toEqual(['reopen', 'reopened'])
    expect(screen.queryByLabelText('Reopened on')).toBeNull()
    fireEvent.click(reopened)
    const on = screen.getByLabelText('Reopened on') as HTMLInputElement
    expect(on.name).toBe('reopened_on')
    expect(on.min).toBe('2026-09-02')
    expect(on.max).toBe(TODAY)
    expect(on.required).toBe(true)
  })
  it('no choice for a legacy undated terminated store, nor for a store that is not terminated', () => {
    setup({ status: 'terminated', end_date: null })
    select('operational')
    expect(screen.queryByLabelText(/The termination was a mistake/)).toBeNull()
  })
})

describe('DetachmentForm: the hidden baseline', () => {
  it('posts what the page loaded, then follows the committed triple and survives a later response without one', async () => {
    const action = vi.fn()
      .mockResolvedValueOnce({ error: 'The status and dates were saved, but the other changes were not: x', lifecycle: { status: 'terminated', startDate: null, endDate: '2026-10-01' } })
      .mockResolvedValueOnce({ error: 'plain failure' })
    const { hidden, submit } = setup({ status: 'operational', start_date: null, end_date: null }, action)
    expect([hidden('initial_status'), hidden('initial_start_date'), hidden('initial_end_date')]).toEqual(['operational', '', ''])
    select('terminated')
    fireEvent.change(screen.getByLabelText('Termination date'), { target: { value: '2026-10-01' } })
    await submit()
    await waitFor(() => expect(hidden('initial_status')).toBe('terminated'))
    expect([hidden('initial_start_date'), hidden('initial_end_date')]).toEqual(['', '2026-10-01'])
    // the first submit posted the OLD baseline
    const first = action.mock.calls[0][1] as FormData
    expect([first.get('initial_status'), first.get('status'), first.get('end_date')]).toEqual(['operational', 'terminated', '2026-10-01'])
    await submit()
    await waitFor(() => expect(screen.getByText('plain failure')).toBeTruthy())
    expect([hidden('initial_status'), hidden('initial_start_date'), hidden('initial_end_date')]).toEqual(['terminated', '', '2026-10-01'])
    const second = action.mock.calls[1][1] as FormData
    expect([second.get('initial_status'), second.get('initial_end_date')]).toEqual(['terminated', '2026-10-01'])
  })

  it('create mode posts no baseline', () => {
    const { hidden } = setup({ id: undefined })
    expect(hidden('initial_status')).toBeUndefined()
  })
})
