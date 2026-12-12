/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { SHELL_CACHE_NAME } from '@/lib/offline/cold-open-forms'

// The hub's "Ready offline" badge must read the CURRENT shell cache generation: opening the old
// literal would silently recreate the dead cache (Task 15).

const identity = { userId: 'u1', roles: ['supervisor'], assignedDetachments: [
    { id: 'd1', name: 'Alpha' },
    { id: 'd2', name: 'Bravo' },
  ],
}
vi.mock('@/lib/offline/identity', async (orig) => ({
  ...(await orig<typeof import('@/lib/offline/identity')>()),
  getAdmittedIdentity: vi.fn(async () => identity),
}))
vi.mock('@/lib/offline/data-owner', () => ({ readDataOwner: async () => 'u1' }))
vi.mock('@/lib/offline/offline-search', () => ({ searchDetachmentsOffline: vi.fn(async () => []) }))
vi.mock('@/lib/offline/local-session', async () => (await import('@/lib/offline/__tests__/helpers/local-user')).localSessionModule())

import { mockLocalUser } from '@/lib/offline/__tests__/helpers/local-user'
import OfflineSupervisorReports from '../OfflineSupervisorReports'
import { BEYOND_12_NEW_PATH } from '@/lib/beyond-12/paths'

const AUG_PATH = '/dashboard/supervisors-portal/daily-reports/augmentation/new'

const open = vi.fn()
beforeEach(() => {
  mockLocalUser('u1')
  open.mockReset()
  open.mockResolvedValue({ keys: async () => [] })
  vi.stubGlobal('caches', { open })
})
afterEach(() => vi.unstubAllGlobals())

describe('OfflineSupervisorReports shell cache', () => {
  it('reads SHELL_CACHE_NAME, never the old cache literal', async () => {
    render(<OfflineSupervisorReports online={false} />)
    await waitFor(() => expect(open).toHaveBeenCalled())
    expect(open).toHaveBeenCalledWith(SHELL_CACHE_NAME)
    expect(open).not.toHaveBeenCalledWith('offline-form-shells')
  })

  it('badges each form from its own cached shells (Beyond 12 too, not just augmentation)', async () => {
    // Alpha (d1): only the Beyond 12 shell is cached. Bravo (d2): only the augmentation shell.
    const base = 'https://example.test'
    open.mockResolvedValue({
      keys: async () => [
        { url: `${base}${BEYOND_12_NEW_PATH}?det=d1` },
        { url: `${base}${AUG_PATH}?det=d2` },
      ],
    })
    render(<OfflineSupervisorReports online={false} />)
    await waitFor(() => expect(open).toHaveBeenCalled())

    const opened = async (name: string) => {
      const row = (await screen.findByText(name)).closest('div.rounded-lg') as HTMLElement
      fireEvent.click(within(row).getByRole('button'))
      return row
    }
    const alpha = await opened('Alpha')
    await waitFor(() =>
      expect(within(alpha).getByText(/Beyond 12 Hours/).textContent).toContain('Ready offline'),
    )
    expect(within(alpha).getByText(/Augmentation/).textContent).toContain('Opens when online')

    const bravo = await opened('Bravo')
    expect(within(bravo).getByText(/Beyond 12 Hours/).textContent).toContain('Opens when online')
    expect(within(bravo).getByText(/Augmentation/).textContent).toContain('Ready offline')
  })
})
