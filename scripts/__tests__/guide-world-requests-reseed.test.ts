import { describe, it, expect } from 'vitest'
import { seed, revert } from '../guides/world/requests.mjs'
import { guideId } from '../guides/guide-world.mjs'

// Re-seeding the guide world on a later day (without --revert) must not trip over the demand snapshot
// the previous day's run left behind. demand_snapshots has PK id AND UNIQUE (detachment_id, snapshot_date)
// (migration 20260504120000); the section writes ONE row with a fixed id dated "today" and upserts it on the
// date key, so on a new day the same id would be inserted again under a new date and hit the primary key
// unless the old row is cleared by id first. A fake client records the calls; the database constraint
// itself is not available to a unit test.

const SNAPSHOT_ID = guideId('f2d0', 1)

type Call = { table: string; op: string; args: unknown[] }

function fakeClient() {
  const calls: Call[] = []
  const sb = {
    from(table: string) {
      const chain: unknown = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (resolve: (v: { error: null }) => void) => resolve({ error: null })
          return (...args: unknown[]) => { calls.push({ table, op: prop, args }); return chain }
        },
      })
      return chain
    },
  }
  const run = async (label: string, p: PromiseLike<{ error: { message: string } | null }>) => {
    const { error } = await p
    if (error) throw new Error(`[guides] ${label}: ${error.message}`)
  }
  return { sb, run, calls }
}

const snapshotCalls = (calls: Call[]) => calls.filter((c) => c.table === 'demand_snapshots')

describe('requests section: demand snapshot', () => {
  for (const today of ['2026-10-14', '2026-10-15', '2026-10-30']) {
    it(`clears its own snapshot by id before upserting it on ${today}`, async () => {
      const { sb, run, calls } = fakeClient()
      await seed({ sb, run, today })
      const ops = snapshotCalls(calls)
      const cleared = ops.findIndex((c) => c.op === 'delete')
      const upserted = ops.findIndex((c) => c.op === 'upsert')
      expect(upserted).toBeGreaterThanOrEqual(0)
      expect(cleared).toBeGreaterThanOrEqual(0)
      expect(cleared).toBeLessThan(upserted)
      expect(ops[cleared + 1]).toMatchObject({ op: 'eq', args: ['id', SNAPSHOT_ID] })
      const [row, options] = ops[upserted].args as [Record<string, unknown>, Record<string, unknown>]
      expect(row).toMatchObject({ id: SNAPSHOT_ID, snapshot_date: today })
      // Still arbitrates on the date key, so a row the nightly snapshot job wrote for today is taken over.
      expect(options).toEqual({ onConflict: 'detachment_id,snapshot_date' })
    })
  }

  it('revert still removes exactly the row the seed writes', async () => {
    const { sb, run, calls } = fakeClient()
    await revert({ sb, run })
    const ops = snapshotCalls(calls)
    expect(ops.map((c) => c.op)).toEqual(['delete', 'eq'])
    expect(ops[1].args).toEqual(['id', SNAPSHOT_ID])
  })
})
