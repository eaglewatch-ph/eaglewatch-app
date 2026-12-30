import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  block: vi.fn(),
  parseWorkbook: vi.fn(),
  batch: { current: null as any },
  fromTables: [] as string[],
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      mocks.fromTables.push(table)
      const q: any = {
        select: () => q, eq: () => q, update: () => q, or: () => q,
        maybeSingle: async () => ({ data: mocks.batch.current, error: null }),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/parse', () => ({ parseDoc201Workbook: mocks.parseWorkbook }))
vi.mock('../unfinished', async (orig) => ({ ...(await orig<typeof import('../unfinished')>()), unfinishedImportBlock: mocks.block }))

import { parseDoc201Import, commitDoc201Import } from '../actions'

const BLOCK_MSG = 'An earlier import (old.xls) stopped halfway. Finish it first (the Finish import button on this page), then upload this file again.'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.fromTables.length = 0
  mocks.block.mockResolvedValue(null)
})

describe('unfinished-import guard in the actions', () => {
  it('parseDoc201Import refuses before parsing or staging anything', async () => {
    mocks.block.mockResolvedValueOnce(BLOCK_MSG)
    const fd = new FormData()
    fd.set('file', new File([new Uint8Array([1])], 'new.xls'))
    fd.set('source', 'old_system')
    expect(await parseDoc201Import(fd)).toEqual({ error: BLOCK_MSG, unfinishedBlock: true })
    expect(mocks.block).toHaveBeenCalledWith(expect.anything())
    expect(mocks.parseWorkbook).not.toHaveBeenCalled()
    expect(mocks.fromTables).toEqual([])
  })

  it('commitDoc201Import: first attempt excludes its own batch and is refused', async () => {
    mocks.batch.current = { id: 'b-new', status: 'preview', file_date: '2026-10-27', source_filename: 'new.xls', parsed_payload: { rows: [], fileDate: null }, commit_plan: null }
    mocks.block.mockResolvedValueOnce(BLOCK_MSG)
    expect(await commitDoc201Import({ importId: 'b-new' })).toEqual({ error: BLOCK_MSG, unfinishedBlock: true })
    expect(mocks.block).toHaveBeenCalledWith(expect.anything(), 'b-new')
  })

  it('commitDoc201Import: a retry (commit_plan set) never consults the guard', async () => {
    mocks.batch.current = { id: 'b-stuck', status: 'preview', file_date: '2026-10-27', source_filename: 'old.xls', parsed_payload: { rows: [], fileDate: null }, commit_plan: { recordWrites: [] } }
    mocks.block.mockResolvedValue(BLOCK_MSG)
    // The replay proceeds past the guard and fails later on the bare mock (type tables etc.);
    // all that matters here is that it was never refused with the block message.
    const res = await commitDoc201Import({ importId: 'b-stuck' }).catch((e: unknown) => ({ thrown: e }))
    expect(res).not.toEqual({ error: BLOCK_MSG })
    expect(mocks.block).not.toHaveBeenCalled()
  })
})
