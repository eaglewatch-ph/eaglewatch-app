// components/dashboard/__tests__/QuickCreateFab.test.tsx
//
// Render-only tests for the mobile quick-create FAB. Covers:
//   * super_admin sees the FAB
//   * 0-classification non-super-admin → FAB doesn't render
//   * Deployment-only classification → only deployment actions show
//   * Toggle opens/closes the menu
//   * aria-expanded reflects state

import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import QuickCreateFab from '../QuickCreateFab'
import type { AdminAccess } from '@/lib/dashboard/launchpad/types'

beforeEach(() => {
  cleanup()
})

const fullAccess: AdminAccess = {
  roles: ['super_admin'],
  isSuperAdmin: true,
  classifications: [],
}
const deploymentOnly: AdminAccess = {
  roles: ['admin'],
  isSuperAdmin: false,
  classifications: ['deployment'],
}
const noAccess: AdminAccess = {
  roles: ['admin'],
  isSuperAdmin: false,
  classifications: [],
}

describe('<QuickCreateFab>', () => {
  it('renders the FAB button for super_admin', () => {
    render(<QuickCreateFab access={fullAccess} />)
    expect(screen.getByLabelText('Quick actions')).toBeInTheDocument()
  })

  it('does not render when no actions visible (0 classifications)', () => {
    const { container } = render(<QuickCreateFab access={noAccess} />)
    expect(container.firstChild).toBeNull()
  })

  it('shows deployment-only actions for deployment admin', () => {
    render(<QuickCreateFab access={deploymentOnly} />)
    const fab = screen.getByLabelText('Quick actions')
    fireEvent.click(fab)
    expect(screen.getByText('Guard Request')).toBeInTheDocument()
    expect(screen.getByText('Guard Movement')).toBeInTheDocument()
    expect(screen.queryByText('NC Tag')).not.toBeInTheDocument() // requires discipline
  })

  it('toggles open/closed on FAB click', () => {
    render(<QuickCreateFab access={fullAccess} />)
    const fab = screen.getByLabelText('Quick actions')
    fireEvent.click(fab)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.click(fab)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('FAB has aria-expanded reflecting state', () => {
    render(<QuickCreateFab access={fullAccess} />)
    const fab = screen.getByLabelText('Quick actions')
    expect(fab.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(fab)
    expect(fab.getAttribute('aria-expanded')).toBe('true')
  })
})
