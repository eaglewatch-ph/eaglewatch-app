import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const ops: Array<{ op: string; filters: Array<[string, unknown]>; patch?: unknown; selected?: string }> = []

vi.mock('@/lib/dar-scope', () => ({ requireSupervisorCoverageOrAdmin: vi.fn(async () => ({ userId: 'u1', employeeId: 'e1', role: 'supervisor' })) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn(() => ({ message: 'slow down' })) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { dar: { handover_save: 'dar.handover_save' } } }))

// A chainable builder that records every .eq filter so tests can assert the
// conditional WHERE (not just the mocked outcome).
function builder(op: string, patch?: unknown) {
  const rec: (typeof ops)[number] = { op, filters: [], patch }
  ops.push(rec)
  const b: Record<string, unknown> = {
    eq(col: string, v: unknown) { rec.filters.push([col, v]); return b },
    select: async (cols: string) => { rec.selected = cols; return { data: op === 'update' ? (s.updateData ?? []) : (s.deleteData ?? []), error: s.selectError ?? null } },
    then(resolve: (v: unknown) => unknown) { return Promise.resolve({ error: s.writeError ?? null }).then(resolve) },
  }
  return b
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      update: (patch: unknown) => builder('update', patch),
      delete: () => builder('delete'),
      insert: async (row: unknown) => { ops.push({ op: 'insert', filters: [], patch: row }); return { error: s.insertError ?? null } },
      upsert: async (row: unknown) => { ops.push({ op: 'upsert', filters: [], patch: row }); return { error: s.upsertError ?? null } },
    }),
  }),
}))

beforeEach(() => { for (const k of Object.keys(s)) delete s[k]; ops.length = 0 })

import { saveHandoverNote } from '../save-handover'

const base = { detachmentId: 'd1', workDate: '2026-09-28', shift: 'DS' as const }
const SAVE_FAILED = 'Could not save the handover note. Please try again.'
const CLEAR_FAILED = 'Could not clear the handover note. Please try again.'
const SUPERSEDED = { error: 'Handover note changed since the check — not applied', superseded: true }

describe('saveHandoverNote — conditional variant (expectedNotes)', () => {
  it('applies the update when the stored note still equals expectedNotes, filtering on it', async () => {
    s.updateData = [{ detachment_id: 'd1' }]
    const res = await saveHandoverNote({ ...base, notes: 'Corrected note.', expectedNotes: ' walang tao ' })
    expect(res).toEqual({ ok: true })
    expect(ops[0].op).toBe('update')
    expect(ops[0].filters).toContainEqual(['notes', 'walang tao'])
  })

  it('refuses with superseded when the stored note no longer matches (zero rows)', async () => {
    s.updateData = []
    expect(await saveHandoverNote({ ...base, notes: 'Corrected note.', expectedNotes: 'walang tao' })).toEqual(SUPERSEDED)
  })

  it('inserts fresh when expectedNotes is blank and no row existed', async () => {
    s.updateData = []
    const res = await saveHandoverNote({ ...base, notes: 'First note.', expectedNotes: '' })
    expect(res).toEqual({ ok: true })
    expect(ops.map((o) => o.op)).toEqual(['update', 'insert'])
  })

  it('a 23505 on that insert (row appeared meanwhile) is superseded', async () => {
    s.updateData = []
    s.insertError = { code: '23505', message: 'dup' }
    expect(await saveHandoverNote({ ...base, notes: 'First note.', expectedNotes: '' })).toEqual(SUPERSEDED)
  })

  it('deletes when clearing to empty and the stored note still matches', async () => {
    s.deleteData = [{ detachment_id: 'd1' }]
    expect(await saveHandoverNote({ ...base, notes: '  ', expectedNotes: 'walang tao' })).toEqual({ ok: true })
    expect(ops[0].filters).toContainEqual(['notes', 'walang tao'])
  })

  it('refuses the clear-to-empty when the stored note no longer matches', async () => {
    s.deleteData = []
    expect(await saveHandoverNote({ ...base, notes: '', expectedNotes: 'walang tao' })).toEqual(SUPERSEDED)
  })

  it('unconditional autosave (no expectedNotes) is unchanged: plain upsert, no notes filter', async () => {
    const res = await saveHandoverNote({ ...base, notes: 'Plain autosave.' })
    expect(res).toEqual({ ok: true })
    expect(ops.map((o) => o.op)).toEqual(['upsert'])
  })

  it('unconditional clear is a delete with no notes filter', async () => {
    expect(await saveHandoverNote({ ...base, notes: '' })).toEqual({ ok: true })
    expect(ops[0].op).toBe('delete')
    expect(ops[0].filters.map((f) => f[0])).toEqual(['detachment_id', 'work_date', 'shift'])
  })

  // 2d Task 7: the unconditional clear now asks for the deleted rows back
  // (.select), but that is outcome-neutral: a policy-denied delete is 0 rows with
  // no error — indistinguishable from a never-saved note. The fix is the DB
  // DELETE policy (20261005100200); scripts/test_dar_handover_supervisor_delete.sql
  // is the evidence. Zero rows is still success — a never-saved note has nothing
  // to delete — so only an error counts.
  it('unconditional clear selects the deleted rows and treats zero rows as ok', async () => {
    s.deleteData = []
    expect(await saveHandoverNote({ ...base, notes: '   ' })).toEqual({ ok: true })
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe('delete')
    expect(ops[0].selected).toBe('detachment_id')
    expect(ops[0].filters).toEqual([['detachment_id', 'd1'], ['work_date', '2026-09-28'], ['shift', 'DS']])
  })

  it('unconditional clear surfaces a delete error instead of reporting ok', async () => {
    s.selectError = { message: 'permission denied' }
    expect(await saveHandoverNote({ ...base, notes: '' })).toEqual({ error: CLEAR_FAILED })
  })

  it('never returns a raw Postgres message: every write path answers with its fixed fallback', async () => {
    const raw = { code: '23505', message: 'duplicate key value violates unique constraint "dar_handover_notes_pkey"' }
    s.upsertError = raw
    expect(await saveHandoverNote({ ...base, notes: 'A note.' })).toEqual({ error: SAVE_FAILED })
    for (const k of Object.keys(s)) delete s[k]
    s.selectError = raw
    expect(await saveHandoverNote({ ...base, notes: '', expectedNotes: 'old' })).toEqual({ error: CLEAR_FAILED })
    expect(await saveHandoverNote({ ...base, notes: 'New.', expectedNotes: 'old' })).toEqual({ error: SAVE_FAILED })
    for (const k of Object.keys(s)) delete s[k]
    s.insertError = { code: '40001', message: 'deadlock detected' }
    expect(await saveHandoverNote({ ...base, notes: 'First.', expectedNotes: '' })).toEqual({ error: SAVE_FAILED })
  })

  it('logs the raw error with a constant message and the detachment id before answering with fixed copy', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const raw = { code: '23505', message: 'duplicate key value violates unique constraint "dar_handover_notes_pkey"' }
    s.upsertError = raw
    await saveHandoverNote({ ...base, notes: 'A note.' })
    expect(spy).toHaveBeenCalledWith('[dar] handover save failed', { detachmentId: 'd1', error: raw })
    spy.mockClear()
    delete s.upsertError
    s.selectError = raw
    await saveHandoverNote({ ...base, notes: 'New.', expectedNotes: 'old' })
    expect(spy).toHaveBeenCalledWith('[dar] handover conditional save failed', { detachmentId: 'd1', error: raw })
    spy.mockRestore()
  })

  it('a P0001 business message still passes through', async () => {
    s.upsertError = { code: 'P0001', message: 'This DAR is locked.' }
    expect(await saveHandoverNote({ ...base, notes: 'A note.' })).toEqual({ error: 'This DAR is locked.' })
  })
})
