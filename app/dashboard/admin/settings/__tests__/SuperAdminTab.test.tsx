// #2230: the View-as picker lists every account on purpose, so a non-active one must say what it is. Without the tag a
// deactivated guard looks like a live one and a Super Admin spends a session swap on it.
import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../impersonation-actions', () => ({ startImpersonation: vi.fn() }))

import SuperAdminTab from '../SuperAdminTab'
import type { ImpersonatableUser } from '../impersonation-actions'

const user = (id: string, status: string): ImpersonatableUser => ({
  userId: id, email: `${id}@example.com`, fullName: `Name ${id}`, roles: ['guard'], employeeType: null, status,
})

describe('SuperAdminTab', () => {
  it('tags a non-active account with its status word and leaves an active one untagged', () => {
    render(<SuperAdminTab configured users={[user('live', 'active'), user('gone', 'inactive'), user('wait', 'pending'), user('no', 'rejected')]} />)
    const rowOf = (n: string) => screen.getByText(n).closest('button')!
    expect(within(rowOf('Name gone')).getByText('Deactivated')).toBeInTheDocument()
    expect(within(rowOf('Name wait')).getByText('Pending')).toBeInTheDocument()
    expect(within(rowOf('Name no')).getByText('Rejected')).toBeInTheDocument()
    expect(within(rowOf('Name live')).queryByText(/active|deactivated|pending|rejected/i)).toBeNull()
  })
})
