// Email channel guard on fanOutNotifications (channel-gating PR). The in-app
// insert always happens for non-skip kinds; the EMAIL leg must additionally
// honor the registry row's channels (surfaced by resolveDispatch), stamp
// channel-suppressed rows' email_sent_at (outbox doctrine: a deliberate drop
// must not sit unstamped), and respect the per-kind fan-out cap.
// Harness modeled on __tests__/lib/movements/filer-email-guard.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { DispatchResult } from '@/lib/notifications/dispatch'

const state = vi.hoisted(() => ({
  inserted: [] as Array<{ recipient_id: string; kind: string }>,
  stampedIds: [] as string[],
}))

const mockSendEmail = vi.hoisted(() => vi.fn(async (..._: unknown[]) => ({ ok: true as const })))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: (...a: unknown[]) => mockSendEmail(...a) }))

const mockLogEmailSend = vi.hoisted(() => vi.fn(async (..._: unknown[]) => {}))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: (...a: unknown[]) => mockLogEmailSend(...a) }))

vi.mock('@/lib/notifications/templates', () => ({
  buildEmailContent: vi.fn(() => ({ subject: 'Request update', html: '<p>test</p>' })),
}))

const mockResolveDispatch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/notifications/dispatch', () => ({
  resolveDispatch: (...a: unknown[]) => mockResolveDispatch(...a),
  isKindDisabled: vi.fn(async () => false),
}))

// Chainable PostgREST stub: every filter method returns the builder; awaiting
// it resolves { data }. Tables override single/maybeSingle/insert/update where
// fanOutNotifications needs a specific shape.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: (table: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const chain = (data: unknown): any => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const b: any = {}
        for (const m of ['select', 'eq', 'neq', 'not', 'in', 'contains', 'gte', 'order', 'limit']) {
          b[m] = () => b
        }
        b.single = async () => ({ data: null })
        b.maybeSingle = async () => ({ data: null })
        b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          Promise.resolve({ data }).then(res, rej)
        return b
      }
      if (table === 'employees') {
        // thenable = the coguards list; single = the subject guard's user_id;
        // maybeSingle = the guard-name lookup in the email leg.
        const b = chain([{ user_id: 'cog-uid' }])
        b.single = async () => ({ data: { user_id: 'guard-uid' } })
        b.maybeSingle = async () => ({ data: { full_name: 'Guard Name' } })
        return b
      }
      if (table === 'profiles') {
        // Serves the batched email lookup (.in) and the supervisor-name
        // maybeSingle (null full_name is tolerated); .overlaps (the admin-tier
        // pool) narrows to the one admin.
        const b = chain([
          { id: 'admin-uid', email: 'admin@example.com' },
          { id: 'cog-uid', email: 'coguard@example.com' },
          { id: 'guard-uid', email: 'guard@example.com' },
          { id: 'sup-uid', email: 'supervisor@example.com' },
        ])
        b.overlaps = () => chain([{ id: 'admin-uid' }])
        return b
      }
      if (table === 'user_notification_preferences') return chain([])
      if (table === 'notifications') {
        const b = chain([])
        b.insert = (rows: Array<{ recipient_id: string; kind: string }>) => {
          state.inserted.push(...rows)
          return {
            select: async () => ({
              data: rows.map((r, i) => ({ id: `n${i}`, recipient_id: r.recipient_id, kind: r.kind })),
            }),
          }
        }
        b.update = () => ({
          // Both stamp shapes: bulk .in('id', ids) for channel suppression,
          // .eq('id', id) for post-send / no-address stamps.
          in: (_c: string, ids: string[]) => {
            state.stampedIds.push(...ids)
            return { then: (res: (v: unknown) => unknown) => Promise.resolve({}).then(res) }
          },
          eq: (_c: string, id: string) => {
            state.stampedIds.push(id)
            return { then: (res: (v: unknown) => unknown) => Promise.resolve({}).then(res) }
          },
        })
        return b
      }
      return chain([])
    },
  })),
}))

import { fanOutNotifications } from '@/lib/guard-requests/notifications'

const REQUEST = {
  id: 'req-1',
  request_type: 'swap_day_off' as const,
  subject_guard_id: 'emp-1',
  filing_supervisor_id: 'sup-uid',
  detachment_id: 'det-1',
  start_date: '2026-08-20',
  end_date: '2026-08-21',
  status: 'pending' as const,
}

const policy = (channels: string[], cap: number | null = null): DispatchResult => ({
  mode: 'legacy',
  channels: channels as ('in_app' | 'email')[],
  emailThrottleSeconds: null,
  emailFanoutCap: cap,
})

beforeEach(() => {
  state.inserted.length = 0
  state.stampedIds.length = 0
  mockSendEmail.mockClear()
  mockResolveDispatch.mockReset()
  process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
})
afterEach(() => {
  delete process.env.EMAIL_NOTIFICATIONS_ENABLED
})

describe('fanOutNotifications email channel guard', () => {
  it('in_app-only kind: inserts rows, sends NO email, stamps email_sent_at', async () => {
    mockResolveDispatch.mockResolvedValue(policy(['in_app']))
    // approved → subject_guard + supervisor, single kind request_approved
    await fanOutNotifications(REQUEST, 'approved')
    expect(state.inserted.map((r) => r.kind)).toEqual(['request_approved', 'request_approved'])
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(state.stampedIds.sort()).toEqual(['n0', 'n1'])
  })

  it('email-enabled kind: emails each recipient with the per-kind throttle arg', async () => {
    mockResolveDispatch.mockResolvedValue(policy(['in_app', 'email']))
    await fanOutNotifications(REQUEST, 'approved')
    expect(mockSendEmail).toHaveBeenCalledTimes(2)
    for (const call of mockSendEmail.mock.calls) {
      expect(call[0]).toMatchObject({ throttle: { source: 'personal', kind: 'request_approved' } })
    }
  })

  it('fan-out cap exceeded: suppresses the whole blast and stamps the rows', async () => {
    mockResolveDispatch.mockResolvedValue(policy(['in_app', 'email'], 1)) // blast of 2 > cap 1
    await fanOutNotifications(REQUEST, 'approved')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(state.stampedIds.sort()).toEqual(['n0', 'n1'])
  })

  it('two kinds, one event: gates each kind independently', async () => {
    // filed on swap → coguards get vote_needed (in_app-only here), admin pool
    // gets request_new_in_queue (email-enabled).
    mockResolveDispatch.mockImplementation(async (_s: string, kind: string) =>
      policy(kind === 'vote_needed' ? ['in_app'] : ['in_app', 'email']))
    await fanOutNotifications(REQUEST, 'filed')
    expect(state.inserted.map((r) => r.kind).sort()).toEqual(['request_new_in_queue', 'vote_needed'])
    // Only the admin-pool kind emails; the coguard row is stamped as suppressed.
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendEmail.mock.calls[0][0]).toMatchObject({
      to: 'admin@example.com',
      log: { kind: 'request_new_in_queue' },
    })
    const voteRowId = `n${state.inserted.findIndex((r) => r.kind === 'vote_needed')}`
    expect(state.stampedIds).toContain(voteRowId)
  })
})
