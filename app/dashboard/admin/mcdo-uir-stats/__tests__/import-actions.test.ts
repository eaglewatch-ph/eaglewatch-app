import { beforeEach, describe, expect, it, vi } from 'vitest'

// importMcdoChunk / finishMcdoImport (plan Task 14). An in-memory Supabase records every write so each refusal can assert that
// NOTHING was written; applyImport is mocked (its own tests cover matching). Synthetic data only.

type Row = Record<string, any>
const IMPORT_ID = 'bbbbbbbb-0000-4000-8000-000000000001'

const db = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  writes: [] as Array<{ table: string; op: string; values: any }>,
}))
const mocks = vi.hoisted(() => ({ gate: vi.fn(), audit: vi.fn(), revalidate: vi.fn(), apply: vi.fn(), preview: vi.fn(), applyLoose: vi.fn(), undoLoose: vi.fn() }))

function builder(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  let op: 'select' | 'insert' | 'upsert' | 'update' = 'select'
  let values: any
  let head = false
  const rows = () => (db.tables[table] ??= []).filter((r) => filters.every((f) => f(r)))
  const run = () => {
    if (op === 'insert' || op === 'upsert') {
      const list: Row[] = (Array.isArray(values) ? values : [values]).map((v: Row, i: number) => ({ id: table === 'mcdo_form_imports' ? IMPORT_ID : i + 1, ...v }))
      db.writes.push({ table, op, values })
      const tbl = (db.tables[table] ??= [])
      for (const v of list) {
        if (table === 'mcdo_form_import_rows' && tbl.some((r) => r.import_id === v.import_id && r.response_id === v.response_id)) continue
        tbl.push(v)
      }
      return { data: list, error: null }
    }
    if (op === 'update') {
      const match = rows()
      db.writes.push({ table, op, values })
      for (const r of match) Object.assign(r, values)
      return { data: match, error: null }
    }
    return head ? { data: null, error: null, count: rows().length } : { data: rows(), error: null }
  }
  const q: any = {
    select: (_c?: string, o?: { head?: boolean }) => ((head = !!o?.head), q),
    insert: (v: any) => ((op = 'insert'), (values = v), q),
    upsert: (v: any) => ((op = 'upsert'), (values = v), q),
    update: (v: any) => ((op = 'update'), (values = v), q),
    eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
    is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
    lt: (c: string, v: any) => (filters.push((r) => r[c] < v), q),
    order: () => q,
    limit: () => q,
    maybeSingle: async () => ({ data: run().data?.[0] ?? null, error: null }),
    single: async () => ({ data: run().data?.[0] ?? null, error: null }),
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  }
  return q
}

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => ({ from: (t: string) => builder(t), rpc: async () => ({ data: true, error: null }) }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.gate, requireSectionEdit: mocks.gate }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: mocks.audit, AUDIT_ACTIONS: {} }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }) }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))
vi.mock('@/lib/mcdo-form/import/apply', () => ({ applyImport: mocks.apply }))
vi.mock('@/lib/mcdo-form/import/loose', () => ({ previewLoose: mocks.preview, applyLoose: mocks.applyLoose, undoLooseLinks: mocks.undoLoose }))
vi.mock('@/lib/mcdo-form/forms-client', () => ({ fetchFormDefinition: vi.fn(), submitResponse: vi.fn() }))
vi.mock('@/lib/mcdo-form/ai-presend', () => ({ runAiPresend: vi.fn() }))
vi.mock('@/lib/mcdo-form/classify', () => ({ classifyReceived: vi.fn() }))
vi.mock('@/lib/mcdo-form/load', () => ({ createLoader: () => ({}) }))
vi.mock('@/lib/mcdo-form/events', () => ({ raiseMcdoNotice: vi.fn(), recordSendEvent: vi.fn() }))

import { applyLooseDuplicates, confirmImport, finishMcdoImport, importMcdoChunk, previewLooseDuplicates, undoLooseDuplicates } from '../actions'

const row = (i: number): Row => ({ responseId: String(9000 + i), storeNumber: '101', dateReported: '2026-10-05', whenDate: null, mcdoType: 'Theft Incident', agency: 'EAGLEWATCH' })
const SUMMARY = { eaglewatchRows: 3, matchedRows: 2, matchRatePct: 66.7 }
const writesTo = (t: string) => db.writes.filter((w) => w.table === t)

beforeEach(() => {
  vi.clearAllMocks()
  db.writes = []
  db.tables = { mcdo_form_imports: [], mcdo_form_import_rows: [] }
  mocks.gate.mockResolvedValue({ ok: true, access: { userId: 'admin-1', isAdmin: true } })
  mocks.apply.mockResolvedValue(SUMMARY)
})

describe('import actions: access', () => {
  it('a non-admin (SA) is denied by both actions and nothing is written', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Not allowed.' })
    await expect(importMcdoChunk(null, [row(1)])).rejects.toThrow('Not allowed.')
    await expect(finishMcdoImport(IMPORT_ID)).rejects.toThrow('Not allowed.')
    expect(db.writes).toHaveLength(0)
    expect(mocks.apply).not.toHaveBeenCalled()
    expect(mocks.gate).toHaveBeenCalledWith('reports-admin', expect.any(String))
  })
})

describe('importMcdoChunk', () => {
  it('first chunk creates the import (loading) and stores the rows; the next chunk appends to it', async () => {
    const a = await importMcdoChunk(null, [row(1), row(2)], 'responses.csv')
    expect(a).toMatchObject({ ok: true, data: { importId: IMPORT_ID, totalRows: 2 } })
    expect(db.tables.mcdo_form_imports[0]).toMatchObject({ status: 'loading', filename: 'responses.csv', uploaded_by: 'admin-1' })
    const b = await importMcdoChunk(IMPORT_ID, [row(3)])
    expect(b).toMatchObject({ ok: true, data: { importId: IMPORT_ID, totalRows: 3 } })
    expect(db.tables.mcdo_form_import_rows).toHaveLength(3)
    expect(db.tables.mcdo_form_import_rows[0]).toMatchObject({ import_id: IMPORT_ID, response_id: '9001', store_number: '101', date_reported: '2026-10-05', agency: 'EAGLEWATCH' })
    expect(mocks.audit).toHaveBeenCalledTimes(1) // the start only, not one event per chunk
  })

  it('a chunk carrying a narrative field is refused whole, with nothing written', async () => {
    const r = await importMcdoChunk(null, [row(1), { ...row(2), narrative: 'Another agency report text' }])
    expect(r).toHaveProperty('error')
    expect(db.writes).toHaveLength(0)
  })

  it('refuses an oversized chunk, a bad import id, and an import that is no longer loading', async () => {
    expect(await importMcdoChunk(null, Array.from({ length: 2001 }, (_, i) => row(i)))).toHaveProperty('error')
    expect(await importMcdoChunk('not-a-uuid', [row(1)])).toHaveProperty('error')
    expect(await importMcdoChunk(IMPORT_ID, [row(1)])).toHaveProperty('error') // no such import
    db.tables.mcdo_form_imports = [{ id: IMPORT_ID, status: 'finished', total_rows: 5 }]
    expect(await importMcdoChunk(IMPORT_ID, [row(1)])).toHaveProperty('error')
    expect(writesTo('mcdo_form_import_rows')).toHaveLength(0)
  })

  it('sending the same chunk twice does not duplicate rows', async () => {
    await importMcdoChunk(null, [row(1), row(2)])
    await importMcdoChunk(IMPORT_ID, [row(1), row(2)])
    expect(db.tables.mcdo_form_import_rows).toHaveLength(2)
  })
})

describe('finishMcdoImport', () => {
  beforeEach(() => {
    db.tables.mcdo_form_imports = [{ id: IMPORT_ID, status: 'loading', total_rows: 3, summary: null }]
  })

  it('applies the import once, stores the summary and marks it finished', async () => {
    const r = await finishMcdoImport(IMPORT_ID)
    expect(r).toEqual({ ok: true, data: { importId: IMPORT_ID, summary: SUMMARY } })
    expect(mocks.apply).toHaveBeenCalledTimes(1)
    expect(mocks.apply).toHaveBeenCalledWith(IMPORT_ID, 'admin-1')
    expect(db.tables.mcdo_form_imports[0]).toMatchObject({ status: 'finished', summary: SUMMARY })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_form.import_finish' }))
  })

  it('a second finish on the same import is refused and applies nothing', async () => {
    await finishMcdoImport(IMPORT_ID)
    mocks.apply.mockClear()
    expect(await finishMcdoImport(IMPORT_ID)).toHaveProperty('error')
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  it('an import with no rows cannot be finished', async () => {
    db.tables.mcdo_form_imports = [{ id: IMPORT_ID, status: 'loading', total_rows: 0 }]
    expect(await finishMcdoImport(IMPORT_ID)).toHaveProperty('error')
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  describe('a claim left behind by a killed worker', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
    const claimed = (finishedAt: string, summary: unknown = null) => {
      db.tables.mcdo_form_imports = [{ id: IMPORT_ID, status: 'finished', total_rows: 3, summary, finished_at: finishedAt, created_at: finishedAt }]
    }

    it('a fresh claim (another worker may still be matching) is refused: nothing is applied or written', async () => {
      claimed(ago(60_000))
      const r = await finishMcdoImport(IMPORT_ID)
      expect(r).toEqual({ error: expect.stringMatching(/still being matched/i) })
      expect(mocks.apply).not.toHaveBeenCalled()
      expect(writesTo('mcdo_form_imports')).toHaveLength(0)
    })

    it('a claim older than ten minutes is taken over: the import is matched again and its summary stored', async () => {
      const old = ago(11 * 60_000)
      claimed(old)
      const r = await finishMcdoImport(IMPORT_ID)
      expect(r).toEqual({ ok: true, data: { importId: IMPORT_ID, summary: SUMMARY } })
      expect(mocks.apply).toHaveBeenCalledTimes(1)
      expect(db.tables.mcdo_form_imports[0]).toMatchObject({ status: 'finished', summary: SUMMARY })
      expect(db.tables.mcdo_form_imports[0].finished_at > old).toBe(true) // the takeover re-stamps the claim, so a third worker is refused
    })

    it('a taken-over claim is fresh again: an immediate second takeover is refused', async () => {
      claimed(ago(11 * 60_000))
      mocks.apply.mockImplementationOnce(async () => {
        expect(await finishMcdoImport(IMPORT_ID)).toEqual({ error: expect.stringMatching(/still being matched/i) })
        return SUMMARY
      })
      expect(await finishMcdoImport(IMPORT_ID)).toMatchObject({ ok: true })
      expect(mocks.apply).toHaveBeenCalledTimes(1)
    })

    it('an old import that DID finish (it has a summary) is never taken over', async () => {
      claimed(ago(60 * 60_000), SUMMARY)
      expect(await finishMcdoImport(IMPORT_ID)).toEqual({ error: 'That import is already finished.' })
      expect(mocks.apply).not.toHaveBeenCalled()
      expect(writesTo('mcdo_form_imports')).toHaveLength(0)
    })

    it('confirming tells the admin what to do for a stale claim, and to wait for a fresh one', async () => {
      claimed(ago(11 * 60_000))
      expect(await confirmImport()).toEqual({ error: expect.stringMatching(/finish the import again/i) })
      claimed(ago(60_000))
      expect(await confirmImport()).toEqual({ error: expect.stringMatching(/still being matched/i) })
      expect(writesTo('mcdo_form_imports')).toHaveLength(0)
    })
  })

  it('when applying fails the import goes back to loading so it can be finished again, with a fixed message', async () => {
    mocks.apply.mockRejectedValueOnce(new Error('connection reset to db.internal'))
    const r = await finishMcdoImport(IMPORT_ID)
    expect(r).toEqual({ error: expect.not.stringContaining('db.internal') })
    expect(db.tables.mcdo_form_imports[0]).toMatchObject({ status: 'loading' })
    expect(await finishMcdoImport(IMPORT_ID)).toMatchObject({ ok: true })
  })
})

describe('looser duplicate actions (#2387)', () => {
  const PREVIEW_ID = 'cccccccc-0000-4000-8000-000000000001'

  it('every one carries the admin + section gate: a non-admin is denied and nothing runs', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Not allowed.' })
    await expect(previewLooseDuplicates(IMPORT_ID)).rejects.toThrow('Not allowed.')
    await expect(applyLooseDuplicates(IMPORT_ID, PREVIEW_ID)).rejects.toThrow('Not allowed.')
    await expect(undoLooseDuplicates(IMPORT_ID)).rejects.toThrow('Not allowed.')
    expect(mocks.preview).not.toHaveBeenCalled()
    expect(mocks.applyLoose).not.toHaveBeenCalled()
    expect(mocks.undoLoose).not.toHaveBeenCalled()
    expect(mocks.gate).toHaveBeenCalledWith('reports-admin', expect.any(String))
  })

  it('refuses malformed ids before any matching or write', async () => {
    expect(await previewLooseDuplicates('nope')).toHaveProperty('error')
    expect(await applyLooseDuplicates(IMPORT_ID, 'not-a-uuid')).toHaveProperty('error')
    expect(await undoLooseDuplicates('')).toHaveProperty('error')
    expect(mocks.preview).not.toHaveBeenCalled()
    expect(mocks.applyLoose).not.toHaveBeenCalled()
    expect(mocks.undoLoose).not.toHaveBeenCalled()
  })

  it('apply passes the reviewed generation and the acting admin, audits the counts and revalidates', async () => {
    mocks.applyLoose.mockResolvedValue({ ok: true, data: { applied: 2, stale: 1, sentSince: 0, refused: 0, failed: 0 } })
    const r = await applyLooseDuplicates(IMPORT_ID, PREVIEW_ID)
    expect(mocks.applyLoose).toHaveBeenCalledWith(IMPORT_ID, PREVIEW_ID, 'admin-1')
    expect(r).toMatchObject({ ok: true, data: { applied: 2, stale: 1 } })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_form.loose_apply', metadata: expect.objectContaining({ import_id: IMPORT_ID, applied: 2 }) }))
    expect(mocks.revalidate).toHaveBeenCalled()
  })

  it('a replaced generation is a fixed sentence, never an exception text, and audits nothing', async () => {
    mocks.applyLoose.mockResolvedValue({ error: 'preview_replaced' })
    expect(await applyLooseDuplicates(IMPORT_ID, PREVIEW_ID)).toEqual({ error: expect.stringContaining('Review the new result') })
    mocks.applyLoose.mockRejectedValue(Object.assign(new Error('boom secret'), { code: 'XX' }))
    const r = await applyLooseDuplicates(IMPORT_ID, PREVIEW_ID)
    expect(JSON.stringify(r)).not.toContain('boom')
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('preview and undo run as the acting admin and audit counts only', async () => {
    mocks.preview.mockResolvedValue({ ok: true, data: { wouldApply: 3, alreadySent: 1, uncertain: 0, weak: 2 } })
    mocks.undoLoose.mockResolvedValue({ ok: true, data: { undone: 3, changed: 1, failed: 0 } })
    await previewLooseDuplicates(IMPORT_ID)
    await undoLooseDuplicates(IMPORT_ID)
    expect(mocks.preview).toHaveBeenCalledWith(IMPORT_ID, 'admin-1')
    expect(mocks.undoLoose).toHaveBeenCalledWith(IMPORT_ID, 'admin-1')
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_form.loose_preview', metadata: expect.objectContaining({ would_apply: 3 }) }))
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_form.loose_undo', metadata: expect.objectContaining({ undone: 3, changed: 1 }) }))
  })

  it('an undo that stopped part-way never says nothing was written, and audits what it did as incomplete', async () => {
    mocks.undoLoose.mockResolvedValue({ error: 'failed', partial: { undone: 8, changed: 1, failed: 0 } })
    const r = (await undoLooseDuplicates(IMPORT_ID)) as { error: string }
    expect(r.error).toContain('some links may already have been undone')
    expect(r.error).not.toContain('Nothing unsafe')
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_form.loose_undo', metadata: expect.objectContaining({ import_id: IMPORT_ID, undone: 8, changed: 1, failed: 0, incomplete: true }) }))
    expect(mocks.revalidate).toHaveBeenCalled()
  })

  it('an undo that throws is the incomplete sentence, never an exception text', async () => {
    mocks.undoLoose.mockRejectedValue(Object.assign(new Error('boom secret'), { code: 'XX' }))
    const r = (await undoLooseDuplicates(IMPORT_ID)) as { error: string }
    expect(r.error).toContain('some links may already have been undone')
    expect(r.error).not.toContain('boom')
    expect(r.error).not.toContain('Nothing unsafe')
  })

  it('an undo that failed before writing anything keeps the nothing-written sentence', async () => {
    mocks.undoLoose.mockResolvedValue({ error: 'failed' })
    expect(await undoLooseDuplicates(IMPORT_ID)).toEqual({ error: expect.stringContaining('Nothing unsafe') })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})
