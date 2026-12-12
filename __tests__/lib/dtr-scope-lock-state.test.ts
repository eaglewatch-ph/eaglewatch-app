import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

import { periodLockState } from '@/lib/dtr-scope'

// A fake client: detachments.maybeSingle() and payroll_periods.maybeSingle() resolve what the test sets.
type Res = { data: unknown; error: unknown } | 'throw'
function client(det: Res, period: Res) {
  const calls: string[] = []
  return {
    calls,
    from(table: string) {
      calls.push(table)
      const res = table === 'detachments' ? det : period
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'lte', 'gte']) q[m] = () => q
      q.maybeSingle = async () => { if (res === 'throw') throw new Error('network'); return res }
      return q
    },
  }
}
const ok = (data: unknown): Res => ({ data, error: null })
const err: Res = { data: null, error: { message: 'boom', code: 'PGRST116' } }

describe('periodLockState — fails CLOSED (a service-role caller has no RLS to lean on; a user client may have its rows hidden by it)', () => {
  it('a closed period → closed', async () => {
    expect(await periodLockState(client(ok({ batch_id: 'b1' }), ok({ status: 'closed' })), 'd1', '2026-10-15')).toBe('closed')
  })
  it('an open period → open', async () => {
    expect(await periodLockState(client(ok({ batch_id: 'b1' }), ok({ status: 'open' })), 'd1', '2026-10-15')).toBe('open')
  })
  it('no payroll period row for the date → open', async () => {
    expect(await periodLockState(client(ok({ batch_id: 'b1' }), ok(null)), 'd1', '2026-10-15')).toBe('open')
  })
  it('a detachment with no batch → open, and the periods table is never read', async () => {
    const c = client(ok({ batch_id: null }), ok(null))
    expect(await periodLockState(c, 'd1', '2026-10-15')).toBe('open')
    expect(c.calls).toEqual(['detachments'])
  })
  it('a detachments read error → unknown', async () => {
    expect(await periodLockState(client(err, ok(null)), 'd1', '2026-10-15')).toBe('unknown')
  })
  it('a payroll_periods read error (e.g. two overlapping rows) → unknown', async () => {
    expect(await periodLockState(client(ok({ batch_id: 'b1' }), err), 'd1', '2026-10-15')).toBe('unknown')
  })
  it('a missing detachment row → unknown', async () => {
    expect(await periodLockState(client(ok(null), ok(null)), 'd1', '2026-10-15')).toBe('unknown')
  })
  it('a thrown read → unknown (never rejects)', async () => {
    expect(await periodLockState(client('throw', ok(null)), 'd1', '2026-10-15')).toBe('unknown')
    expect(await periodLockState(client(ok({ batch_id: 'b1' }), 'throw'), 'd1', '2026-10-15')).toBe('unknown')
  })
})
