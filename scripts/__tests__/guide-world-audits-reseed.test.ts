import { describe, it, expect } from 'vitest'
import { seed, revert } from '../guides/world/audits.mjs'

// Re-seeding the audits section on a LATER day (without --revert) must not leave the previous run's rows
// behind. biometric_violations / biometric_scan_events are written with ignoreDuplicates under sequence-based
// ids whose dates are counted from the previous cut-off's start, so on a new cut-off the same ids would be
// skipped and the Audits tab would keep showing the old period. The seed therefore removes exactly what its own
// revert removes before it inserts. A fake client records the calls; the database itself is not available.

type Call = { table: string; op: string; args: unknown[] }

function fakeClient() {
  const calls: Call[] = []
  const sb = {
    from(table: string) {
      const chain: unknown = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (resolve: (v: { error: null }) => void) => resolve({ error: null })
          if (prop === 'maybeSingle') {
            return () => Promise.resolve({ data: table === 'payroll_batches' ? { id: 'batch-1' } : null, error: null })
          }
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

const OWNED = ['biometric_violations', 'biometric_scan_events', 'dar_entries', 'biometric_import_batches']

const deletes = (calls: Call[]) => calls.map((c, i) => ({ ...c, i })).filter((c) => c.op === 'delete' && OWNED.includes(c.table))

describe('audits section: re-seed on a later day', () => {
  for (const today of ['2026-10-14', '2026-10-29', '2026-11-03']) {
    it(`removes its own rows before inserting any on ${today}`, async () => {
      const { sb, run, calls } = fakeClient()
      await seed({ sb, run, today })
      const firstInsert = calls.findIndex((c) => c.op === 'upsert' && c.table.startsWith('biometric_'))
      expect(firstInsert).toBeGreaterThanOrEqual(0)
      const before = deletes(calls).filter((c) => c.i < firstInsert)
      expect(before.map((c) => c.table).sort()).toEqual([...OWNED].sort())
    })

    it(`deletes exactly the id ranges its revert deletes on ${today}`, async () => {
      const seeded = fakeClient()
      await seed({ sb: seeded.sb, run: seeded.run, today })
      const reverted = fakeClient()
      await revert({ sb: reverted.sb, run: reverted.run })
      const shape = (calls: Call[]) => {
        const out: string[] = []
        calls.forEach((c, i) => {
          if (c.op !== 'delete' || !OWNED.includes(c.table)) return
          const rest = calls.slice(i + 1, i + 3).map((x) => `${x.op}:${JSON.stringify(x.args)}`)
          out.push(`${c.table}|${rest.join('|')}`)
        })
        return out
      }
      expect(shape(seeded.calls)).toEqual(shape(reverted.calls))
    })
  }
})
