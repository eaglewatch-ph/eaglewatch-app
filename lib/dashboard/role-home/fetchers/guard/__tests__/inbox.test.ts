import { describe, expect, it } from 'vitest'
import { getGuardInbox } from '../inbox'

/** Minimal PostgREST stand-in: the count read and the latest-3 read of notifications. */
function sb(rows: { id: string; kind: string; payload: unknown; created_at: string }[]) {
  const q: Record<string, unknown> = {
    select: (_c: string, o?: { head?: boolean }) => { (q as { head?: boolean }).head = !!o?.head; return q },
    eq: () => q, is: () => q, order: () => q,
    limit: () => Promise.resolve({ data: rows, error: null }),
    then: (res: (v: unknown) => unknown) => Promise.resolve(res({ count: rows.length, error: null })),
  }
  return { from: () => ({ ...q, select: (_c: string, o?: { head?: boolean }) => (o?.head ? { eq: () => ({ is: () => Promise.resolve({ count: rows.length }) }) } : q) }) }
}

describe('getGuardInbox: Ask-SAs digest preview', () => {
  const digest = { digest: true, stores: [
    { detachment_id: 'd1', shift: 'day', store: 'Alpha' }, { detachment_id: 'd1', shift: 'night', store: 'Alpha' },
    { detachment_id: 'd2', shift: 'day', store: 'Beta' }, { detachment_id: 'd3', shift: 'day', store: 'Gamma' }] }

  it('a multi-store digest previews as one line of comma-separated stores (no newline run-together), with the card title', async () => {
    const out = await getGuardInbox(sb([{ id: 'n1', kind: 'store_shifts.dq_confirm_post', payload: digest, created_at: '2026-10-12T00:00:00Z' }]), 'u1')
    expect(out.latest[0].title).toBe('Please confirm 4 store posts')
    expect(out.latest[0].body).toBe('Alpha (day), Alpha (night), Beta (day), Gamma (day)')
    expect(out.latest[0].body).not.toContain('\n')
    expect(out.latest[0].href).toBeNull()
  })

  it('a single-store card keeps its note', async () => {
    const out = await getGuardInbox(sb([{ id: 'n2', kind: 'store_shifts.dq_confirm_post', payload: { store: 'McDo X', shift: 'day', note: 'the note' }, created_at: '2026-10-12T00:00:00Z' }]), 'u1')
    expect(out.latest[0].body).toBe('the note')
  })
})
