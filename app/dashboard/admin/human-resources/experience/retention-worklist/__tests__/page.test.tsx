import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// The failure caught: the loader's paged and chunked reads throw FetchAllRowsError, which the page did not catch, so a dropped read
// reached the route error page instead of the "Couldn't load" panel.
const load = vi.hoisted(() => vi.fn())
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: vi.fn(async () => ({})) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn() }))
vi.mock('../data', () => ({ loadRetentionWorklist: load }))

import RetentionWorklistPage from '../page'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'

const page = () => RetentionWorklistPage({ searchParams: Promise.resolve({}) })

describe('RetentionWorklistPage', () => {
  it('shows the "Couldn\'t load" panel when a paged read fails', async () => {
    load.mockRejectedValueOnce(new FetchAllRowsError({ message: 'timeout' }))
    render(await page())
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load")
  })

  it('lets any other error propagate', async () => {
    load.mockRejectedValueOnce(new Error('boom'))
    await expect(page()).rejects.toThrow('boom')
  })
})
