// lib/notifications/delivery-status.test.ts
import { describe, it, expect, vi } from 'vitest'

// The module imports 'server-only' and createAdminClient at module scope. This file
// tests the pure cores; the query wrappers are tested in delivery-status.queries.test.ts.
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { throw new Error('pure tests only — query tests live in delivery-status.queries.test.ts') } }))

import { rollupDeliveryEvents, computeBouncedWarnings, summarizeDelivery, type DeliveryEventRow } from './delivery-status'

const T0 = '2026-08-01T00:00:00.000Z'
const T1 = '2026-08-02T00:00:00.000Z'
const T2 = '2026-08-03T00:00:00.000Z'
const NOW_MS = Date.parse('2026-08-14T00:00:00.000Z')

function ev(partial: Partial<DeliveryEventRow>): DeliveryEventRow {
  return {
    provider_message_id: 'm1', event_type: 'sent', recipients: ['a@x.co'],
    occurred_at: T0, bounce_type: null, bounce_sub_type: null, bounce_message: null,
    ...partial,
  }
}

describe('rollupDeliveryEvents', () => {
  it('precedence: bounced beats delivered beats delayed beats sent', () => {
    const m = rollupDeliveryEvents([
      ev({ event_type: 'sent', occurred_at: T0 }),
      ev({ event_type: 'delivery_delayed', occurred_at: T1 }),
      ev({ event_type: 'delivered', occurred_at: T2 }),
    ])
    expect(m.get('a@x.co')).toMatchObject({ status: 'delivered', occurredAt: T2 })
  })

  it('a bounce is terminal even when a later delivered arrives for the same address', () => {
    const m = rollupDeliveryEvents([
      ev({ event_type: 'bounced', occurred_at: T0, bounce_message: 'gone' }),
      ev({ event_type: 'delivered', occurred_at: T2 }),
    ])
    expect(m.get('a@x.co')).toMatchObject({ status: 'bounced', bounceMessage: 'gone' })
  })

  it('delayed rolls up as delayed when nothing stronger arrived', () => {
    const m = rollupDeliveryEvents([ev({ event_type: 'sent' }), ev({ event_type: 'delivery_delayed', occurred_at: T1 })])
    expect(m.get('a@x.co')?.status).toBe('delayed')
  })

  it('same precedence: latest occurred_at wins', () => {
    const m = rollupDeliveryEvents([
      ev({ event_type: 'delivered', occurred_at: T0 }),
      ev({ event_type: 'delivered', occurred_at: T2 }),
    ])
    expect(m.get('a@x.co')?.occurredAt).toBe(T2)
  })

  it('multi-address events fan out per address; keys are lowercase', () => {
    const m = rollupDeliveryEvents([ev({ recipients: ['A@X.co', 'b@y.co'], event_type: 'delivered' })])
    expect(m.get('a@x.co')?.status).toBe('delivered')
    expect(m.get('b@y.co')?.status).toBe('delivered')
  })

  it('complained and failed map to their own statuses at bounce precedence', () => {
    expect(rollupDeliveryEvents([ev({ event_type: 'complained' })]).get('a@x.co')?.status).toBe('complained')
    expect(rollupDeliveryEvents([ev({ event_type: 'failed' })]).get('a@x.co')?.status).toBe('failed')
  })
})

describe('computeBouncedWarnings', () => {
  it('warns for a Permanent bounce with no later delivery', () => {
    const w = computeBouncedWarnings([ev({ event_type: 'bounced', bounce_type: 'Permanent', bounce_message: 'gone', occurred_at: T1 })], ['a@x.co'], NOW_MS)
    expect(w).toEqual([{ email: 'a@x.co', occurredAt: T1, reason: 'gone' }])
  })

  it('does not warn for a Temporary bounce', () => {
    expect(computeBouncedWarnings([ev({ event_type: 'bounced', bounce_type: 'Temporary', occurred_at: T1 })], ['a@x.co'], NOW_MS)).toEqual([])
  })

  it('warns for a complaint', () => {
    expect(computeBouncedWarnings([ev({ event_type: 'complained', occurred_at: T1 })], ['a@x.co'], NOW_MS)).toHaveLength(1)
  })

  it('a delivered NEWER than the bounce clears the warning (self-healing)', () => {
    const rows = [
      ev({ event_type: 'bounced', bounce_type: 'Permanent', occurred_at: T0 }),
      ev({ event_type: 'delivered', occurred_at: T1, provider_message_id: 'm2' }),
    ]
    expect(computeBouncedWarnings(rows, ['a@x.co'], NOW_MS)).toEqual([])
  })

  it('a delivered OLDER than the bounce does not clear it', () => {
    const rows = [
      ev({ event_type: 'delivered', occurred_at: T0 }),
      ev({ event_type: 'bounced', bounce_type: 'Permanent', occurred_at: T1 }),
    ]
    expect(computeBouncedWarnings(rows, ['a@x.co'], NOW_MS)).toHaveLength(1)
  })

  it('a bounce older than 12 months is stale and stops warning', () => {
    const old = '2025-07-01T00:00:00.000Z'
    expect(computeBouncedWarnings([ev({ event_type: 'bounced', bounce_type: 'Permanent', occurred_at: old })], ['a@x.co'], NOW_MS)).toEqual([])
  })

  it('spec §7 purge interaction (fixed clocks): bounce cleared by delivered stays cleared after the delivered row ages out, because the bounce is then stale too', () => {
    const bounceAt = '2025-06-01T00:00:00.000Z'   // > 12 months before NOW
    // The delivered row that cleared it (2025-07-01) has been purged (12-month
    // retention) — simulate by NOT including it. The bounce alone must not warn.
    expect(computeBouncedWarnings([ev({ event_type: 'bounced', bounce_type: 'Permanent', occurred_at: bounceAt })], ['a@x.co'], NOW_MS)).toEqual([])
  })

  it('only returns warnings for the asked-about addresses, case-insensitively', () => {
    const rows = [ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['client@corp.ph'], occurred_at: T1 })]
    expect(computeBouncedWarnings(rows, ['CLIENT@corp.ph'], NOW_MS)).toHaveLength(1)
    expect(computeBouncedWarnings(rows, ['other@corp.ph'], NOW_MS)).toEqual([])
  })

  it('returns multiple warnings sorted by email', () => {
    const rows = [
      ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['zed@corp.ph'], occurred_at: T1 }),
      ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['amy@corp.ph'], occurred_at: T1, provider_message_id: 'm2' }),
    ]
    const w = computeBouncedWarnings(rows, ['zed@corp.ph', 'amy@corp.ph'], NOW_MS)
    expect(w.map((x) => x.email)).toEqual(['amy@corp.ph', 'zed@corp.ph'])
  })
})

describe('summarizeDelivery', () => {
  it('returns null when there is no rollup at all, and when the rollup is empty', () => {
    expect(summarizeDelivery(undefined)).toBeNull()
    expect(summarizeDelivery(new Map())).toBeNull()
  })

  it('all-delivered: worst is delivered, counts are pluralised as a bare count', () => {
    const rollup = rollupDeliveryEvents([
      ev({ event_type: 'delivered', recipients: ['a@x.co'] }),
      ev({ event_type: 'delivered', recipients: ['b@x.co'] }),
    ])
    expect(summarizeDelivery(rollup)).toEqual({ worst: 'delivered', text: '2 delivered' })
  })

  it('mixed bounce + delivered: worst-first ordering, not insertion order', () => {
    const rollup = rollupDeliveryEvents([
      ev({ event_type: 'delivered', recipients: ['a@x.co'] }),
      ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['b@x.co'] }),
    ])
    expect(summarizeDelivery(rollup)).toEqual({ worst: 'bounced', text: '1 bounced · 1 delivered' })
  })
})
