import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'

// The Actor dropdown labels each actor's role with the same words the table's ActorPill uses,
// not the raw audit_log.actor_role text — a Department Manager reads "(Dept. Mgr.)", never
// "(department_manager)".
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/audit-log',
  useSearchParams: () => new URLSearchParams(),
}))

import { AUDIT_ACTOR_ROLES } from '@/lib/audit-log'
import AuditLogFilters from '../AuditLogFilters'
import ActorPill, { actorRoleLabel } from '../ActorPill'

const actorSelect = () =>
  screen.getAllByRole('combobox').find((el) => within(el).queryByRole('option', { name: 'Any actor' }))!

describe('AuditLogFilters actor dropdown', () => {
  it('shows the friendly role label for each actor', () => {
    render(
      <AuditLogFilters
        actors={[
          { id: 'a1', email: 'dm@example.com', role: 'department_manager' },
          { id: 'a2', email: 'super@example.com', role: 'super_admin' },
          { id: 'a3', email: 'sa@example.com', role: 'sa' },
          { id: 'a4', email: null, role: null },
        ]}
      />,
    )
    const names = within(actorSelect()).getAllByRole('option').map((o) => o.textContent?.trim())
    expect(names).toEqual(['Any actor', 'dm@example.com (Dept. Mgr.)', 'super@example.com (Super)', 'sa@example.com (SA)', 'a4'])
    expect(actorSelect().textContent).not.toMatch(/department_manager|super_admin/)
  })

  it('falls back to the raw value for a role it has no label for', () => {
    render(<AuditLogFilters actors={[{ id: 'a1', email: 'x@example.com', role: 'legacy_role' }]} />)
    expect(within(actorSelect()).getByRole('option', { name: 'x@example.com (legacy_role)' })).toBeInTheDocument()
  })
})

describe('actorRoleLabel', () => {
  it('matches the ActorPill text for every role the audit_log CHECK allows', () => {
    for (const role of AUDIT_ACTOR_ROLES) {
      const { unmount } = render(<ActorPill role={role} />)
      const pillText = document.body.textContent
      expect(actorRoleLabel(role)).toBe(pillText)
      expect(actorRoleLabel(role)).not.toBe(role)
      unmount()
    }
  })
})
