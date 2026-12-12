import { describe, it, expect } from 'vitest'
import { fillPooledNames, type PooledNameRow } from './pooled-names'

/** A fake `detachments` table served through select().in().order().range() (the shape selectAllInChunks drives). */
function fakeDb(table: { id: string; name: string }[], opts: { error?: string } = {}) {
  const reads: string[][] = []
  const db = {
    from: (_t: string) => {
      let ids: string[] = []
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.in = (_c: string, chunk: string[]) => { ids = chunk; reads.push(chunk); return b }
      b.order = () => b
      b.range = async (from: number, to: number) => {
        if (opts.error) return { data: null, error: { message: opts.error } }
        return { data: table.filter((r) => ids.includes(r.id)).slice(from, to + 1), error: null }
      }
      return b
    },
  }
  return { db, reads }
}

const row = (over: Partial<PooledNameRow>): PooledNameRow => ({
  id: 'x', name: 'X', health: null, pooled_into_detachment_id: null, pooled_into_name: null, ...over,
})

describe('fillPooledNames', () => {
  it('takes the main name from the loaded rows when the main is in the same set (no read)', async () => {
    const { db, reads } = fakeDb([])
    const rows = [row({ id: 'm', name: 'Main' }), row({ id: 's', health: 'pooled', pooled_into_detachment_id: 'm' })]
    await fillPooledNames(db, rows)
    expect(rows[1].pooled_into_name).toBe('Main')
    expect(reads).toEqual([])
  })

  it('reads the names of mains outside the loaded set (filtered out by client / search)', async () => {
    const { db } = fakeDb([{ id: 'm', name: 'Far Main' }])
    const rows = [row({ id: 's', health: 'pooled', pooled_into_detachment_id: 'm' })]
    await fillPooledNames(db, rows)
    expect(rows[0].pooled_into_name).toBe('Far Main')
  })

  it('ignores a non-pooled row that still carries a stale pooled_into_detachment_id', async () => {
    const { db, reads } = fakeDb([{ id: 'old', name: 'Old Main' }])
    const rows = [row({ id: 'g', health: 'green', pooled_into_detachment_id: 'old' })]
    await fillPooledNames(db, rows)
    expect(rows[0].pooled_into_name).toBeNull()
    expect(reads).toEqual([])
  })

  it('a failed read rejects (never a silently nameless sub)', async () => {
    const { db } = fakeDb([], { error: 'boom' })
    const rows = [row({ id: 's', health: 'pooled', pooled_into_detachment_id: 'm' })]
    await expect(fillPooledNames(db, rows)).rejects.toThrow()
  })
})
