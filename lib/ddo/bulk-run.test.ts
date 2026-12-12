// lib/ddo/bulk-run.test.ts
// runDdoBulkGeneration's per-detachment failure text reaches the materials page and the cron digest: a thrown
// raw DB message must be replaced by the fixed fallback (and logged server-side).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const createDetachmentDdo = vi.hoisted(() => vi.fn())
vi.mock('server-only', () => ({}))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/ddo/actions', () => ({ createDetachmentDdo }))

import { runDdoBulkGeneration } from './bulk-run'
import { DdoGenerationError } from './generation-error'

// insert().select().single() resolves the run row; the guard_count select is only hit when something generated.
const supabase = {
  from: (table: string) => table === 'ddo_bulk_runs'
    ? { insert: () => ({ select: () => ({ single: async () => ({ data: { id: 'run-1' } }) }) }) }
    : { select: () => ({ in: async () => ({ data: [{ id: 'ddo-ok', guard_count: 3 }], error: null }) }) },
} as never

const opts = {
  targetIds: ['d-bad', 'd-ok'], nameById: new Map([['d-bad', 'Alpha'], ['d-ok', 'Bravo']]),
  actorId: 'u1', runType: 'manual', scopeLabel: 'All', issuedDate: '2026-11-01', periodMonth: '2026-11',
}

beforeEach(() => {
  createDetachmentDdo.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('runDdoBulkGeneration — failure text', () => {
  it('replaces a thrown raw DB message with the fixed fallback and logs the raw error', async () => {
    const raw = new Error('duplicate key value violates unique constraint "detachment_ddos_period_key"')
    createDetachmentDdo.mockRejectedValueOnce(raw).mockResolvedValueOnce('ddo-ok')
    const { summary, runId } = await runDdoBulkGeneration(supabase, opts)
    expect(summary.failed).toEqual([{ detachmentId: 'd-bad', name: 'Alpha', error: 'Failed to generate.' }])
    expect(summary.generated).toBe(1)
    expect(runId).toBe('run-1')
    expect(console.error).toHaveBeenCalledWith('[ddo-bulk] generation failed', { detachmentId: 'd-bad', error: raw })
  })

  it('passes a DdoGenerationError message through (already fixed, user-facing copy)', async () => {
    createDetachmentDdo.mockRejectedValueOnce(new DdoGenerationError('Detachment not found.')).mockResolvedValueOnce('ddo-ok')
    const { summary } = await runDdoBulkGeneration(supabase, opts)
    expect(summary.failed).toEqual([{ detachmentId: 'd-bad', name: 'Alpha', error: 'Detachment not found.' }])
  })

  it('a non-Error rejection also lands on the fallback', async () => {
    createDetachmentDdo.mockRejectedValueOnce('boom').mockResolvedValueOnce('ddo-ok')
    const { summary } = await runDdoBulkGeneration(supabase, opts)
    expect(summary.failed[0].error).toBe('Failed to generate.')
  })
})
