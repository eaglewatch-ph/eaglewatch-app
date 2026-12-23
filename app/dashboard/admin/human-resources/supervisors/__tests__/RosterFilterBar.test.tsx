import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failure caught: changing one filter rewrote the whole query string, so typing a name silently cleared the chosen city, the sort
// and the role kind.
const replace = vi.fn()
const current = new URLSearchParams('city=Manila&sort=desc&kind=support&page=3')
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
  usePathname: () => '/dashboard/admin/human-resources/supervisors',
  useSearchParams: () => current,
}))

import RosterFilterBar from '../RosterFilterBar'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

beforeEach(() => {
  replace.mockClear()
  __resetUrlParamsOptimistic()
})

describe('RosterFilterBar', () => {
  it('typing a name keeps the city, sort and role kind already in the URL', async () => {
    render(<RosterFilterBar detachments={[]} initial={{}} />)
    const input = screen.getByText(/^Search by name/).parentElement!.querySelector('input')!
    fireEvent.change(input, { target: { value: 'Pgtap' } })
    await waitFor(() => expect(replace).toHaveBeenCalled())
    const next = new URL(replace.mock.calls[0][0] as string, 'http://localhost').searchParams
    expect(Object.fromEntries(next)).toEqual({ city: 'Manila', sort: 'desc', kind: 'support', q: 'Pgtap' })
  })
})
