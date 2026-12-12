// The Manage Users activity log for a login. #2932: a link made by the sign-up trigger is written by the SYSTEM actor with a source, and the
// peek must say so; every other row keeps its display. Each test names the wrong line an admin would otherwise read.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import type { UserAuditEntry } from '../actions'

const actions = vi.hoisted(() => ({ getUserAuditLog: vi.fn() }))
vi.mock('../actions', () => actions)

import UserAuditPeek from '../UserAuditPeek'

const entry = (extra: Partial<UserAuditEntry>): UserAuditEntry => ({
  id: 'a1', action: 'user.employee.link', actorEmail: null, actorRole: 'system', fmtTime: 'Dec 3, 9:00 AM', metadata: null, ...extra,
})

async function open(entries: UserAuditEntry[]) {
  actions.getUserAuditLog.mockResolvedValue(entries)
  render(<UserAuditPeek userId="u1" />)
  fireEvent.click(screen.getByRole('button', { name: /activity log/i }))
  await waitFor(() => expect(screen.getByText('Linked to employee')).toBeTruthy())
}

afterEach(() => { cleanup(); actions.getUserAuditLog.mockReset() })

describe('UserAuditPeek link rows', () => {
  it('a sign-up link by email reads "matched by email at sign-up" and "automatic"', async () => {
    await open([entry({ metadata: { source: 'signup_email', employee_id: 'e1', slot: 'primary' } })])
    expect(screen.getByText(/matched by email at sign-up/)).toBeTruthy()
    expect(screen.getByText('automatic')).toBeTruthy()
  })

  it('a link made by the invite redemption RPC reads "via training invite" and names its actor, never "automatic"', async () => {
    await open([entry({ actorRole: 'guard', actorEmail: 'guard@example.com', metadata: { source: 'training_invite', invite_id: 'i1', employee_id: 'e1', slot: 'alias' } })])
    expect(screen.getByText(/via training invite/)).toBeTruthy()
    expect(screen.getByText('by guard@example.com')).toBeTruthy()
    expect(screen.queryByText('automatic')).toBeNull()
  })

  it('a system-actor row claiming source training_invite is not labelled automatic (the sign-up trigger only writes signup_email)', async () => {
    await open([entry({ metadata: { source: 'training_invite', invite_id: 'i1', employee_id: 'e1', slot: 'alias' } })])
    expect(screen.queryByText('automatic')).toBeNull()
  })

  it('a manual link with no actor email is not labelled automatic (a missing email alone does not mean the system did it)', async () => {
    await open([entry({ actorRole: 'anonymous', actorEmail: null, metadata: { guard_code: 'GC-001' } })])
    expect(screen.getByText(/guard GC-001/)).toBeTruthy()
    expect(screen.queryByText('automatic')).toBeNull()
  })

  it('a manual link still names the person who made it', async () => {
    await open([entry({ actorRole: 'guard', actorEmail: 'guard@example.com', metadata: { source: 'profile_setup', guard_code: 'GC-001' } })])
    expect(screen.getByText('by guard@example.com')).toBeTruthy()
    expect(screen.queryByText('automatic')).toBeNull()
  })
})
