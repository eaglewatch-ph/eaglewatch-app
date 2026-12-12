import { describe, it, expect, vi, beforeEach } from 'vitest'

// What the DDO generator shows on failure: the app's own messages (gate refusal, "Detachment not found.", a SQL
// business-rule RAISE) pass through; a raw DB error or an unexpected exception is replaced by fixed copy, and the
// raw error is logged server-side first.

const m = vi.hoisted(() => ({
  gate: { ok: true } as { ok: true } | { ok: false; error: string },
  det: { name: 'Det One', ddo_shift_hours: 12 } as Record<string, unknown> | null,
  empErr: null as { code?: string; message: string } | null,
  insErr: null as { code?: string; message: string } | null,
  voidErr: null as { code?: string; message: string } | null,
  detThrows: null as unknown,
}))

function from(table: string) {
  const b: Record<string, unknown> = {}
  for (const k of ['select', 'eq', 'neq', 'in', 'is', 'not', 'gte', 'lte', 'order', 'limit', 'or', 'insert', 'update']) b[k] = () => b
  b.maybeSingle = () => {
    if (table === 'detachments' && m.detThrows) return Promise.reject(m.detThrows)
    const data = table === 'detachments' ? m.det : table === 'detachment_ddos' ? { id: 'ddo-1', detachment_id: 'det-1', voided_at: null } : null
    return Promise.resolve({ data, error: null })
  }
  b.single = () => Promise.resolve(m.insErr ? { data: null, error: m.insErr } : { data: { id: 'ddo-1' }, error: null })
  b.then = (resolve: (v: unknown) => void) => {
    const error = table === 'employees' ? m.empErr : table === 'detachment_ddos' ? m.voidErr : null
    resolve({ data: [], error, count: table === 'detachment_ddos' ? 0 : undefined })
  }
  return b
}

vi.mock('server-only', () => ({}))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from, auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => m.gate }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: async () => {},
  AUDIT_ACTIONS: { ddo: { generate: 'ddo.generate', void: 'ddo.void' } },
}))
vi.mock('@/lib/ddo/regen', () => ({ resolveOpenRegenRequests: async () => {} }))
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectInChunks: async (ids: string[], fn: (chunk: string[]) => PromiseLike<{ data: unknown[] | null }>) =>
    (await fn(ids)).data ?? [],
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { createDetachmentDdo, generateDetachmentDdo, voidDetachmentDdo } from '../actions'
import { DdoGenerationError } from '@/lib/ddo/generation-error'

const RAW = 'duplicate key value violates unique constraint "detachment_ddos_period_key"'
const input = { detachmentId: 'det-1', issuedDate: '2026-11-05', periodMonth: '2026-11', actorId: 'u1' }

beforeEach(() => {
  m.gate = { ok: true }
  m.det = { name: 'Det One', ddo_shift_hours: 12 }
  m.empErr = null
  m.insErr = null
  m.voidErr = null
  m.detThrows = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('createDetachmentDdo — thrown messages', () => {
  it('gate refusal and not-found keep their messages, as DdoGenerationError', async () => {
    m.gate = { ok: false, error: 'You do not have permission to generate a duty detail order.' }
    await expect(createDetachmentDdo({ from } as never, input)).rejects.toMatchObject({
      name: 'DdoGenerationError', message: 'You do not have permission to generate a duty detail order.',
    })
    m.gate = { ok: true }
    m.det = null
    const err = await createDetachmentDdo({ from } as never, input).catch((e) => e)
    expect(err).toBeInstanceOf(DdoGenerationError)
    expect(err.message).toBe('Detachment not found.')
  })

  it('redacts a raw roster-load DB error and logs it first', async () => {
    const dbErr = { code: '42P01', message: 'relation "employees" does not exist' }
    m.empErr = dbErr
    const err = await createDetachmentDdo({ from } as never, input).catch((e) => e)
    expect(err).toBeInstanceOf(DdoGenerationError)
    expect(err.message).toBe('Could not load the detachment roster. Please try again.')
    expect(console.error).toHaveBeenCalledWith('[ddo-generate] roster load failed', { detachmentId: 'det-1', error: dbErr })
  })

  it('redacts a raw insert DB error and logs it first', async () => {
    const dbErr = { code: '23505', message: RAW }
    m.insErr = dbErr
    const err = await createDetachmentDdo({ from } as never, input).catch((e) => e)
    expect(err).toBeInstanceOf(DdoGenerationError)
    expect(err.message).toBe('Could not save the duty detail order. Please try again.')
    expect(console.error).toHaveBeenCalledWith('[ddo-generate] insert failed', { detachmentId: 'det-1', error: dbErr })
  })

  it('passes a P0001 business-rule message through', async () => {
    m.empErr = { code: 'P0001', message: 'Detachment is closed' }
    await expect(createDetachmentDdo({ from } as never, input)).rejects.toMatchObject({ message: 'Detachment is closed' })
    m.empErr = null
    m.insErr = { code: 'P0001', message: 'A DDO already exists for this period' }
    await expect(createDetachmentDdo({ from } as never, input)).rejects.toMatchObject({
      message: 'A DDO already exists for this period',
    })
  })
})

describe('generateDetachmentDdo — returned message', () => {
  it('returns the gate and not-found messages unchanged', async () => {
    m.det = null
    expect(await generateDetachmentDdo('det-1', '2026-11-05', '2026-11')).toEqual({ error: 'Detachment not found.' })
  })

  it('returns the P0001 text and the redacted fallback for a raw DB error', async () => {
    m.insErr = { code: 'P0001', message: 'A DDO already exists for this period' }
    expect(await generateDetachmentDdo('det-1', '2026-11-05', '2026-11')).toEqual({
      error: 'A DDO already exists for this period',
    })
    m.insErr = { code: '23505', message: RAW }
    const res = await generateDetachmentDdo('det-1', '2026-11-05', '2026-11')
    expect(res).toEqual({ error: 'Could not save the duty detail order. Please try again.' })
    expect(JSON.stringify(res)).not.toContain('duplicate key')
  })

  it('replaces an unexpected exception with the fixed fallback and logs it', async () => {
    const boom = new Error('TypeError: cannot read properties of undefined (reading "x")')
    m.detThrows = boom
    expect(await generateDetachmentDdo('det-1', '2026-11-05', '2026-11')).toEqual({ error: 'Failed to generate DDO.' })
    expect(console.error).toHaveBeenCalledWith('[ddo-generate] unexpected failure', { detachmentId: 'det-1', error: boom })
  })
})

describe('voidDetachmentDdo — returned message', () => {
  it('redacts a raw update error and logs it; passes P0001 through', async () => {
    const dbErr = { code: '42501', message: 'permission denied for table detachment_ddos' }
    m.voidErr = dbErr
    expect(await voidDetachmentDdo('ddo-1', 'typo')).toEqual({ error: 'Could not void the duty detail order. Please try again.' })
    expect(console.error).toHaveBeenCalledWith('[ddo-void] update failed', { ddoId: 'ddo-1', error: dbErr })
    m.voidErr = { code: 'P0001', message: 'This DDO is already voided' }
    expect(await voidDetachmentDdo('ddo-1', 'typo')).toEqual({ error: 'This DDO is already voided' })
  })
})
