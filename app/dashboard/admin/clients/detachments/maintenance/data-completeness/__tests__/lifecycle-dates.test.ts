import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TERMINATION_COPY as C } from '@/lib/detachments/termination'

// Data Completeness can still FIX a termination date but can no longer erase one, put one on an
// active store, set a future one, or create one before the start date — refused up front with
// store names (no partial apply for validation problems); the DB trigger stays the final word.

const READ_FAILED = "Couldn't check the stores' dates — try again."

type Row = { id: string; name: string; status: string; start_date: string | null; end_date: string | null }

const m = vi.hoisted(() => ({
  rows: [] as Row[],
  updates: [] as { values: Record<string, unknown>; ids: string[] }[],
  updateError: null as { code?: string; message: string } | null,
  lifecycleReads: 0,
  lifecycleReadError: null as { message: string } | null,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: vi.fn() }))
// The stored values of the fields being patched (contact fields among them) are read by the server's client.
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => false,
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: (_c: string, v: string) => ({ single: async () => ({ data: m.rows.find((r) => r.id === v) ?? null, error: null }) }),
        in: async (_c: string, ids: string[]) => ({ data: m.rows.filter((r) => ids.includes(r.id)), error: null }),
      }),
    }),
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: async () => ({ ok: true }),
  requireSectionEdit: async () => ({ ok: true }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { detachment: { data_remediation: 'detachment.data_remediation' } },
}))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-07' }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => {
        let ids: string[] | null = null
        const q = {
          in: (_c: string, v: string[]) => { ids = v; return q },
          order: () => q,
          range: async () => {
            m.lifecycleReads++
            if (m.lifecycleReadError) return { data: null, error: m.lifecycleReadError }
            return { data: m.rows.filter((r) => !ids || ids.includes(r.id)), error: null }
          },
        }
        return q
      },
      update: (values: Record<string, unknown>) => ({
        eq: async (_c: string, id: string) => { if (!m.updateError) m.updates.push({ values, ids: [id] }); return { error: m.updateError } },
        in: async (_c: string, ids: string[]) => { if (!m.updateError) m.updates.push({ values, ids }); return { error: m.updateError } },
      }),
    }),
  }),
}))

import { patchDetachmentFields, bulkPatchDetachmentFields, importDetachmentFields } from '../actions'

beforeEach(() => {
  m.updates = []
  m.updateError = null
  m.lifecycleReads = 0
  m.lifecycleReadError = null
  m.rows = [
    { id: 'a', name: 'Alpha', status: 'operational', start_date: '2026-01-01', end_date: null },
    { id: 'b', name: 'Bravo', status: 'terminated', start_date: '2026-01-01', end_date: '2026-09-01' },
    { id: 'c', name: 'Charlie', status: 'terminated', start_date: '2026-01-01', end_date: null },
  ]
})

describe('patchDetachmentFields — termination date rules', () => {
  it('refuses a date on an active store, naming it, and writes nothing', async () => {
    expect(await patchDetachmentFields('a', { end_date: '2026-09-01' })).toEqual({ error: `${C.activeDated} (Alpha)` })
    expect(m.updates).toEqual([])
  })

  it('refuses a start date after the existing termination date', async () => {
    expect(await patchDetachmentFields('b', { start_date: '2026-09-02' })).toEqual({ error: `${C.beforeStart} (Bravo)` })
    expect(m.updates).toEqual([])
  })

  it('refuses erasing a termination date', async () => {
    expect(await patchDetachmentFields('b', { end_date: '' })).toEqual({ error: C.cantClear })
    expect(m.updates).toEqual([])
  })

  it('refuses a future termination date', async () => {
    expect(await patchDetachmentFields('c', { end_date: '2026-10-08' })).toEqual({ error: `${C.future} (Charlie)` })
  })

  it('still fixes a termination date, and accepts today (PHT)', async () => {
    expect(await patchDetachmentFields('b', { end_date: '2026-09-15' })).toEqual({ ok: true })
    expect(await patchDetachmentFields('c', { end_date: '2026-10-07' })).toEqual({ ok: true })
    expect(m.updates.map((u) => u.values)).toEqual([{ end_date: '2026-09-15' }, { end_date: '2026-10-07' }])
  })

  it('does not read the row for unrelated fields', async () => {
    expect(await patchDetachmentFields('a', { email: 'a@b.co' })).toEqual({ ok: true })
    expect(m.lifecycleReads).toBe(0)
  })

  it('fails closed when the stores cannot be read: friendly error, nothing written', async () => {
    m.lifecycleReadError = { message: 'connection reset' }
    expect(await patchDetachmentFields('b', { end_date: '2026-09-15' })).toEqual({ error: READ_FAILED })
    expect(m.updates).toEqual([])
  })
})

describe('bulkPatchDetachmentFields — termination date rules', () => {
  it('refuses the WHOLE batch when one store is active, naming it, with zero updates', async () => {
    expect(await bulkPatchDetachmentFields(['a', 'b', 'c'], { end_date: '2026-09-01' }))
      .toEqual({ error: `${C.activeDated} (Alpha)` })
    expect(m.updates).toEqual([])
  })

  it('applies when every store passes', async () => {
    expect(await bulkPatchDetachmentFields(['b', 'c'], { end_date: '2026-09-01' })).toEqual({ ok: true, count: 2 })
    expect(m.updates).toHaveLength(1)
  })

  it('fails closed when the stores cannot be read: friendly error, zero writes', async () => {
    m.lifecycleReadError = { message: 'connection reset' }
    expect(await bulkPatchDetachmentFields(['b', 'c'], { end_date: '2026-09-01' })).toEqual({ error: READ_FAILED })
    expect(m.updates).toEqual([])
  })

  it('a genuine write error keeps the partial-failure report and maps unknown DB text', async () => {
    m.updateError = { code: '42501', message: 'new row violates row-level security policy for table "detachments"' }
    expect(await bulkPatchDetachmentFields(['b', 'c'], { end_date: '2026-09-01' })).toEqual({ error: C.generic })
  })
})

describe('importDetachmentFields — termination date rules', () => {
  it('sends a future date to failed and still applies the valid row', async () => {
    m.rows[0].status = 'terminated'
    const res = await importDetachmentFields([
      { id: 'a', patch: { end_date: '2026-10-08' } },
      { id: 'c', patch: { end_date: '2026-09-01' } },
    ])
    expect(res).toEqual({ ok: true, applied: 1, failed: [{ id: 'a', error: `${C.future} (Alpha)` }] })
    expect(m.updates.map((u) => u.ids)).toEqual([['c']])
  })

  it('sends a date for an active store to failed', async () => {
    const res = await importDetachmentFields([{ id: 'a', patch: { end_date: '2026-09-01' } }])
    expect(res).toEqual({ ok: true, applied: 0, failed: [{ id: 'a', error: `${C.activeDated} (Alpha)` }] })
    expect(m.updates).toEqual([])
  })

  it('names the future rule for a terminated store with a future date', async () => {
    const res = await importDetachmentFields([{ id: 'c', patch: { end_date: '2026-10-08' } }])
    expect(res).toEqual({ ok: true, applied: 0, failed: [{ id: 'c', error: `${C.future} (Charlie)` }] })
  })
})

describe('importDetachmentFields — lifecycle read failure', () => {
  it('reads the date-bearing stores once, in one pre-read, not per row', async () => {
    m.rows[0].status = 'terminated'
    await importDetachmentFields([
      { id: 'a', patch: { end_date: '2026-09-01' } },
      { id: 'c', patch: { end_date: '2026-09-02' } },
      { id: 'b', patch: { email: 'b@x.co' } },
    ])
    expect(m.lifecycleReads).toBe(1)
  })

  it('date rows fail closed, other rows still apply, the report still comes back', async () => {
    m.lifecycleReadError = { message: 'connection reset' }
    const res = await importDetachmentFields([
      { id: 'c', patch: { end_date: '2026-09-01' } },
      { id: 'a', patch: { email: 'a@b.co' } },
      { id: 'b', patch: { start_date: '2026-01-02' } },
    ])
    expect(res).toEqual({
      ok: true, applied: 1,
      failed: [{ id: 'c', error: READ_FAILED }, { id: 'b', error: READ_FAILED }],
    })
    expect(m.updates.map((u) => u.ids)).toEqual([['a']])
  })
})

describe('DB error mapping', () => {
  it('surfaces our own trigger text for 23514', async () => {
    m.updateError = { code: '23514', message: C.future }
    expect(await patchDetachmentFields('a', { email: 'a@b.co' })).toEqual({ error: C.future })
  })

  it('turns a raw RLS message into the generic copy', async () => {
    m.updateError = { code: '42501', message: 'new row violates row-level security policy for table "detachments"' }
    expect(await patchDetachmentFields('a', { email: 'a@b.co' })).toEqual({ error: C.generic })
  })

  it('keeps the raw message for an unrelated DB failure', async () => {
    m.updateError = { code: '23505', message: 'duplicate key value violates unique constraint "x"' }
    expect(await patchDetachmentFields('a', { email: 'a@b.co' })).toEqual({ error: 'duplicate key value violates unique constraint "x"' })
  })
})
