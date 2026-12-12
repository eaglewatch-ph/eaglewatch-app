/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'

// The offline hub's daily-report card is for supervisors (assigned detachments)
// and admins (typeahead over every cached detachment). "Admin" is the admin
// TIER (isAdminRole), not only the injected 'admin' role (CLAUDE.md #18).

let identity: { userId: string; roles: string[]; assignedDetachments: null } | null = null
vi.mock('@/lib/offline/identity', async (orig) => ({ ...(await orig<typeof import('@/lib/offline/identity')>()), getAdmittedIdentity: vi.fn(async () => identity) }))
vi.mock('@/lib/offline/local-session', async () => (await import('@/lib/offline/__tests__/helpers/local-user')).localSessionModule())
vi.mock('@/lib/offline/data-owner', () => ({ readDataOwner: async () => 'u1' }))
vi.mock('@/lib/offline/offline-search', () => ({ searchDetachmentsOffline: vi.fn(async () => []) }))
vi.mock('@/lib/offline/cold-open-shells', () => ({ cachedDetIds: () => new Set<string>() }))

import { mockLocalUser } from '@/lib/offline/__tests__/helpers/local-user'
import OfflineSupervisorReports from '../OfflineSupervisorReports'

beforeEach(() => {
  identity = null
  mockLocalUser('u1')
})

describe('OfflineSupervisorReports admin tier', () => {
  it.each(['admin', 'super_admin', 'department_manager'])(
    'shows the admin detachment typeahead for a %s with no assigned detachments',
    async (role) => {
      identity = { userId: 'u1', roles: [role], assignedDetachments: null }
      render(<OfflineSupervisorReports online />)
      expect(await screen.findByPlaceholderText('Search a detachment…')).toBeInTheDocument()
    },
  )

  it('renders nothing for a guard (no assigned detachments, not admin tier)', async () => {
    identity = { userId: 'u1', roles: ['guard'], assignedDetachments: null }
    const { container } = render(<OfflineSupervisorReports online />)
    await waitFor(() => expect(container).toBeEmptyDOMElement())
  })
})
