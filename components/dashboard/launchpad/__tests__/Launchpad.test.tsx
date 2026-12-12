// components/dashboard/launchpad/__tests__/Launchpad.test.tsx
//
// Composition smoke test for <Launchpad>. Verifies that the 4 sub-panels
// (Quick Action / Power-User / Recents / Section Tiles) compose correctly,
// RBAC gates work end-to-end, count badges render, and the collapse prop
// hides the body. Section H1 of V3 Admin Dashboard Phase 2.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react'
import Launchpad from '../Launchpad'
import type { AdminAccess, LaunchpadCounts } from '@/lib/dashboard/launchpad/types'

// --- mock server actions ----------------------------------------------
// Launchpad imports two server-action modules that pull in
// `lib/supabase/server.ts` → `next/headers`, which can't be evaluated in
// jsdom. Stub both so the component mounts cleanly. The polling effect
// fires on a 60s interval so the no-op mock is sufficient for these
// render-only smoke tests.
vi.mock('@/lib/dashboard/actions/launchpad', () => ({
  getLaunchpadCounts: vi.fn(async () => ({ ok: true as const, data: {
    employees: 501, detachments: 627, saPayroll: 3, allowanceReview: 8,
    dailyReportsToday: 12, deviationPendingToday: 5,
    darTotalToday: 240, supervisorsActive: 18, pendingDmcsThisPeriod: 4,
    pendingPostProposals: 7,
  }})),
}))

vi.mock('@/lib/dashboard/actions/launchpad-prefs', () => ({
  setLaunchpadCollapsed: vi.fn(async () => ({ ok: true as const })),
}))

// The mobile default is persisted only once the page has finished streaming
// in; a test can hold that moment back by setting `settle.wait`.
const settle = vi.hoisted(() => ({ wait: null as Promise<void> | null }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => settle.wait ?? Promise.resolve() }))

// RecentsPanel reads from localStorage on mount via getRecents(); jsdom
// provides localStorage by default. Reset between tests to avoid leakage.
beforeEach(() => {
  cleanup()
  if (typeof window !== 'undefined') {
    window.localStorage.clear()
  }
})

const superAdmin: AdminAccess = {
  roles: ['super_admin'],
  isSuperAdmin: true,
  classifications: [],
}

const deploymentOnly: AdminAccess = {
  roles: ['admin'],
  isSuperAdmin: false,
  classifications: ['deployment'],
}

const noClassifications: AdminAccess = {
  roles: ['admin'],
  isSuperAdmin: false,
  classifications: [],
}

const fullCounts: LaunchpadCounts = {
  employees: 501,
  detachments: 627,
  saPayroll: 3,
  allowanceReview: 8,
  dailyReportsToday: 12,
  deviationPendingToday: 5,
  darTotalToday: 240,
  supervisorsActive: 18,
  pendingDmcsThisPeriod: 4,
  pendingPostProposals: 7,
}

describe('<Launchpad>', () => {
  it('renders all 4 sub-panel section headers for super_admin', () => {
    render(<Launchpad initialCounts={fullCounts} access={superAdmin} initialCollapsed={false} initialCountsAt={1700000000} />)
    // The outer header has subtitle text "Quick actions · recents · ..." that
    // also matches /Quick Action/i, so we look for the precise h3 labels.
    expect(screen.getByRole('heading', { name: 'Quick Action', level: 3 })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Power-User', level: 3 })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Recents', level: 3 })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Jump to destination', level: 3 })).toBeInTheDocument()
  })

  it('renders Quick Action items for super_admin', () => {
    render(<Launchpad initialCounts={fullCounts} access={superAdmin} initialCollapsed={false} initialCountsAt={1700000000} />)
    expect(screen.getByText('Demand Chart')).toBeInTheDocument()
    expect(screen.getByText('Guard Movement')).toBeInTheDocument()
  })

  it('hides Power-User non-public items for non-super_admin', () => {
    render(<Launchpad initialCounts={fullCounts} access={deploymentOnly} initialCollapsed={false} initialCountsAt={1700000000} />)
    expect(screen.queryByText('Broadcast Announcement')).not.toBeInTheDocument()
    expect(screen.queryByText('Admin RBAC')).not.toBeInTheDocument()
    expect(screen.getByText('Audit Log')).toBeInTheDocument()
  })

  it('hides classification-gated items when admin has zero classifications', () => {
    // With no classifications, Demand Chart / Guard Movement / NC Tag etc.
    // are gated out; only `requires: null` items remain (Employees in QA,
    // Audit Log in Power-User). This is the actual behavior — there is no
    // hard "no quick actions" empty state because some items are null-gated.
    render(<Launchpad initialCounts={fullCounts} access={noClassifications} initialCollapsed={false} initialCountsAt={1700000000} />)
    expect(screen.queryByText('Demand Chart')).not.toBeInTheDocument()
    expect(screen.queryByText('Guard Movement')).not.toBeInTheDocument()
    expect(screen.queryByText('NC Tag')).not.toBeInTheDocument()
    // null-gated items still show
    const employeesMatches = screen.getAllByText('Employees')
    expect(employeesMatches.length).toBeGreaterThan(0)
    expect(screen.getByText('Audit Log')).toBeInTheDocument()
  })

  it('renders count badges on tiles that have countKey', () => {
    render(<Launchpad initialCounts={fullCounts} access={superAdmin} initialCollapsed={false} initialCountsAt={1700000000} />)
    expect(screen.getByText(/501 active/i)).toBeInTheDocument()
    expect(screen.getByText(/627 active/i)).toBeInTheDocument()
  })

  it('hides body when initialCollapsed is true', () => {
    render(<Launchpad initialCounts={fullCounts} access={superAdmin} initialCollapsed={true} initialCountsAt={1700000000} />)
    // Header is always visible; body content is hidden — sub-panel h3s gone.
    expect(screen.queryByRole('heading', { name: 'Quick Action', level: 3 })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Jump to destination', level: 3 })).not.toBeInTheDocument()
    // But the sticky outer header label still renders
    expect(screen.getByText('Launchpad')).toBeInTheDocument()
    // aria-expanded reflects collapsed state
    expect(screen.getByRole('button', { expanded: false })).toBeInTheDocument()
  })

  describe('mobile default-collapse', () => {
    function mockMatchMedia(matches: boolean) {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia
    }

    it('default-collapses on mobile when no prior preference exists', async () => {
      mockMatchMedia(true) // mobile viewport
      render(
        <Launchpad
          initialCounts={fullCounts}
          access={superAdmin}
          initialCollapsed={false}
          initialCountsAt={1700000000}
          hasPreference={false}
        />,
      )
      // After mount effect runs, body should be collapsed.
      // React Testing Library's render flushes effects synchronously for this case.
      expect(screen.queryByRole('heading', { name: 'Quick Action', level: 3 })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { expanded: false })).toBeInTheDocument()
    })

    it('a toggle before the page settles wins over the deferred mobile default', async () => {
      mockMatchMedia(true)
      let release!: () => void
      settle.wait = new Promise<void>((r) => { release = r })
      const { setLaunchpadCollapsed } = await import('@/lib/dashboard/actions/launchpad-prefs')
      vi.mocked(setLaunchpadCollapsed).mockClear()
      try {
        render(
          <Launchpad
            initialCounts={fullCounts}
            access={superAdmin}
            initialCollapsed={false}
            initialCountsAt={1700000000}
            hasPreference={false}
          />,
        )
        fireEvent.click(screen.getByRole('button', { expanded: false })) // the user expands it again
        await act(async () => { release() })
        expect(vi.mocked(setLaunchpadCollapsed).mock.calls).toEqual([[false]])
        expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
      } finally {
        settle.wait = null
      }
    })

    it('does NOT auto-collapse on mobile when a preference already exists', () => {
      mockMatchMedia(true) // mobile viewport
      render(
        <Launchpad
          initialCounts={fullCounts}
          access={superAdmin}
          initialCollapsed={false}
          initialCountsAt={1700000000}
          hasPreference={true}
        />,
      )
      // Body stays expanded — the user has previously chosen expanded.
      expect(screen.getByRole('heading', { name: 'Quick Action', level: 3 })).toBeInTheDocument()
      expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
    })

    it('does NOT auto-collapse on desktop even when no preference exists', () => {
      mockMatchMedia(false) // desktop viewport
      render(
        <Launchpad
          initialCounts={fullCounts}
          access={superAdmin}
          initialCollapsed={false}
          initialCountsAt={1700000000}
          hasPreference={false}
        />,
      )
      // Desktop stays expanded.
      expect(screen.getByRole('heading', { name: 'Quick Action', level: 3 })).toBeInTheDocument()
      expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
    })
  })
})
