import { describe, it, expect, vi } from 'vitest'
import { loadImportHistory } from '../history'

// A tiny admin stub: the first from('mcdo_store_imports') answers the list, the second the "undoable" lookup, the third the blocking previews.
function stub(listRows: unknown[], blockingRows: unknown[] = []) {
  const selects: string[] = []
  const filters: string[][] = []
  let n = 0
  const admin = {
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      const mine: string[] = []
      for (const m of ['eq', 'not', 'order', 'in', 'limit']) b[m] = (...a: unknown[]) => { mine.push(`${m}:${a.join(',')}`); return b }
      b.select = (cols: string) => { if (table === 'mcdo_store_imports') selects.push(cols); return b }
      b.then = (resolve: (v: unknown) => void) => {
        if (table === 'profiles') return resolve({ data: [], error: null })
        n += 1
        filters.push(mine)
        return resolve({ data: n === 1 ? listRows : n === 3 ? blockingRows : [], error: null })
      }
      return b
    },
  }
  return { admin: admin as never, selects, filters }
}

const raw = (o: Record<string, unknown>) => ({
  id: 'i1', source_quarter: 'Sep 2026', imported_by: null, status: 'committed', counts: null, file_path: null,
  created_at: '2026-09-01T00:00:00Z', committed_at: null, file_saved_at: null, superseded_by: null, ...o,
})

describe('loadImportHistory', () => {
  it('reads only JSON paths of the heavy columns, never the whole payload or pre-image', async () => {
    const { admin, selects } = stub([])
    await loadImportHistory(admin)
    expect(selects[0]).toContain('parsed_payload->>fileSavedAt')
    expect(selects[0]).toContain('pre_image->>supersededBy')
    expect(selects[0]).not.toMatch(/(^|[ ,])parsed_payload(,|$)/)
    expect(selects[0]).not.toMatch(/(^|[ ,])pre_image(,|$)/)
  })

  it('maps the file date and resolves the import a superseded row was folded into', async () => {
    const { admin } = stub([
      raw({ id: 'new', source_quarter: 'Oct 2026', file_saved_at: '2026-09-30T00:00:00Z' }),
      raw({ id: 'old', source_quarter: 'Sep 2026', status: 'superseded', superseded_by: 'new' }),
      raw({ id: 'orphan', status: 'superseded', superseded_by: 'elsewhere' }),
    ])
    const rows = await loadImportHistory(admin)
    expect(rows.find((r) => r.id === 'new')).toMatchObject({ fileSavedAt: '2026-09-30T00:00:00Z', foldedIntoQuarter: null })
    expect(rows.find((r) => r.id === 'old')).toMatchObject({ status: 'superseded', foldedIntoQuarter: 'Oct 2026', revertable: false })
    expect(rows.find((r) => r.id === 'orphan')!.foldedIntoQuarter).toBeNull()
  })
})

describe('loadImportHistory: stopped half-way previews', () => {
  // Failure caught: a preview with a pre-image blocks every Confirm, but an old one fell out of the newest-20 list, so it had no Discard button.
  it('lists a blocking preview older than the newest rows, loaded by the Confirm predicate (preview, pre_image not null), flagged and sorted by date', async () => {
    const { admin, filters } = stub(
      [raw({ id: 'new', created_at: '2026-09-02T00:00:00Z' })],
      [raw({ id: 'old', status: 'preview', created_at: '2026-01-01T00:00:00Z' }), raw({ id: 'new', status: 'preview', created_at: '2026-09-02T00:00:00Z' })],
    )
    const rows = await loadImportHistory(admin)
    expect(rows.map((r) => r.id)).toEqual(['new', 'old'])
    expect(rows.find((r) => r.id === 'old')).toMatchObject({ stoppedHalfway: true })
    expect(rows.find((r) => r.id === 'new')).toMatchObject({ stoppedHalfway: true })
    expect(filters[2]).toEqual(expect.arrayContaining(['eq:status,preview', 'not:pre_image,is,']))
    expect(filters[2].some((f) => f.startsWith('limit'))).toBe(false)
  })

  it('a plain preview (no pre-image) is not flagged', async () => {
    const { admin } = stub([raw({ id: 'p', status: 'preview' })])
    expect((await loadImportHistory(admin))[0].stoppedHalfway).toBe(false)
  })
})

describe('loadImportHistory read failures', () => {
  // Fails the nth read (1 = the list, 2 = the undoable lookup); every other read answers with nothing.
  function failing(failAt: 'list' | 'profiles' | 'revertable') {
    let n = 0
    const admin = {
      from: (table: string) => {
        const b: Record<string, unknown> = {}
        for (const m of ['eq', 'not', 'order', 'in', 'limit', 'select']) b[m] = () => b
        b.then = (resolve: (v: unknown) => void) => {
          const which = table === 'profiles' ? 'profiles' : (++n === 1 ? 'list' : 'revertable')
          const rows = which === 'list' ? [{ id: 'i1', source_quarter: 'Sep 2026', imported_by: 'u1', status: 'committed', counts: null, file_path: null, created_at: '2026-09-01T00:00:00Z', committed_at: null, file_saved_at: null, superseded_by: null }] : []
          return resolve(which === failAt ? { data: null, error: { code: 'XX000' } } : { data: rows, error: null })
        }
        return b
      },
    }
    return admin as never
  }

  it.each(['list', 'profiles', 'revertable'] as const)('throws (to the error boundary) when the %s read fails, never "no imports"', async (failAt) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(loadImportHistory(failing(failAt))).rejects.toThrow('Could not load the import history')
    expect(spy).toHaveBeenCalledWith('[mcdo-import-history] read failed', { kind: failAt, code: 'XX000' })
    spy.mockRestore()
  })
})
