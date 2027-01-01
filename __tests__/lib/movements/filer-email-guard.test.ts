import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSendEmail = vi.fn(async (..._: unknown[]) => ({ ok: true as const }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: (...a: unknown[]) => mockSendEmail(...a) }))

const mockGetMeta = vi.fn()
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: (...a: unknown[]) => mockGetMeta(...a) }))

// resolveDispatch makes real DB calls — mock it to return the legacy branch so
// fireFilerMovementNotification reaches the email block under test.
const mockResolveDispatch = vi.fn()
vi.mock('@/lib/notifications/dispatch', () => ({
  resolveDispatch: (...a: unknown[]) => mockResolveDispatch(...a),
}))

// buildEmailContent is a pure template builder; stub to avoid pulling in
// the full template graph in unit tests.
vi.mock('@/lib/notifications/templates', () => ({
  buildEmailContent: vi.fn(() => ({ subject: 'Movement update', html: '<p>test</p>' })),
}))

// notifySupervisors is called only for flagged events — stub to keep it inert.
vi.mock('@/lib/notifications/supervisor-notify', () => ({
  notifySupervisors: vi.fn(async () => {}),
}))

// createAdminClient throws without env vars; stub it: the inbox insert and the
// filer's e-mail address read go through it.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      insert: vi.fn(async () => ({ error: null })),
      select: vi.fn(() => ({ in: vi.fn(async () => ({ data: [{ id: 'filer-uid', email: 'filer@example.com' }], error: null, status: 200 })) })),
    })),
  })),
}))

// Mock the server Supabase client. Each from() call returns a fresh builder
// with table-specific maybeSingle() results so parallel Promise.all calls
// (profiles + employees in the email block) don't clobber each other.
vi.mock('@/lib/supabase/server', () => {
  return {
    createClient: vi.fn(async () => ({
      from: vi.fn((table: string) => {
        const makeBuilder = (result: unknown) => {
          const b: Record<string, unknown> = {}
          for (const m of ['select', 'eq', 'is', 'order', 'limit']) {
            b[m] = vi.fn(() => b)
          }
          b.insert = vi.fn(async () => ({ error: null }))
          b.maybeSingle = vi.fn(async () => result)
          // .in() is a terminal call in emailFilerRecipients' batched profile
          // lookup (unlike the other chain methods above) — resolve directly
          // to an array-wrapped `data`, mirroring PostgREST's .in() shape.
          b.in = vi.fn(async () => {
            const d = (result as { data?: unknown })?.data
            return { data: d == null ? [] : Array.isArray(d) ? d : [d] }
          })
          return b
        }

        if (table === 'guard_movement_reports') {
          return makeBuilder({
            data: {
              submitted_by: 'filer-uid',
              guard_id: 'guard-id',
              detachment_id: 'det-id',
              movement_type: 'resigned',
              reviewer_notes: null,
            },
          })
        }
        if (table === 'user_notification_preferences') return makeBuilder({ data: null })
        if (table === 'employees') return makeBuilder({ data: { full_name: 'Guard Name' } })
        // profiles — serves three distinct select() calls (roles, full_name, email)
        // PLUS the batched .in('id', recipientIds) lookup in emailFilerRecipients;
        // returning all four fields makes every query succeed regardless of which
        // columns were selected. `id` matches submitted_by so the .in() lookup
        // (keyed by recipient id) resolves to this row.
        return makeBuilder({
          data: { id: 'filer-uid', roles: [], full_name: 'Actor Name', email: 'filer@example.com' },
        })
      }),
    })),
  }
})

import { fireFilerMovementNotification } from '@/lib/movements/notifications'

beforeEach(() => {
  mockSendEmail.mockClear()
  mockGetMeta.mockClear()
  mockResolveDispatch.mockClear()
  // Default: legacy branch so the function proceeds to the email block.
  mockResolveDispatch.mockResolvedValue({ mode: 'legacy' })
  process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
})

// fireFilerMovementNotification(event, { movementId, actorUserId })
// Reaching the legacy email block requires:
//   - the mock movement row to have submitted_by set (non-admin filer)
//   - resolveDispatch returning { mode: 'legacy' }
//   - actorUserId: null (skips the actor-profile query, simplifying the mock)
//   - EVENT: 'acknowledged' (shouldNotifyFilerSupervisor returns false → no
//     supervisor copy; movement_acknowledged IS in OPTIONAL_NOTIFICATIONS so
//     the pref query fires, but data: null means no opt-out → continues)
describe('fireFilerMovementNotification registry guard', () => {
  it('does NOT email when channels exclude email', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
    await fireFilerMovementNotification('acknowledged', { movementId: 'move-1', actorUserId: null })
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('does NOT email when the kind is disabled', async () => {
    mockGetMeta.mockResolvedValue({ enabled: false, channels: ['in_app', 'email'] })
    await fireFilerMovementNotification('acknowledged', { movementId: 'move-1', actorUserId: null })
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('DOES email when channels include email', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    await fireFilerMovementNotification('acknowledged', { movementId: 'move-1', actorUserId: null })
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })
})
