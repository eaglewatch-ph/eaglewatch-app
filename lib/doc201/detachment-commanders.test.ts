import { describe, expect, it } from 'vitest'
import { pickDetachmentCommanders, withDetachmentCommanders, type CommanderCandidate } from './detachment-commanders'

const DET = '11111111-1111-4111-8111-111111111111'
const row = (over: Partial<CommanderCandidate>): CommanderCandidate => ({
  detachment_id: DET, position: 'Detachment Commander', full_name: 'Cmdr, One', status: 'on_duty', created_at: '2026-01-02T00:00:00Z', ...over,
})

describe('pickDetachmentCommanders', () => {
  // Catches: the Detachment Commander column naming an assistant or a plain supervisor.
  it('ignores assistants, supervisors and rows with no position', () => {
    const m = pickDetachmentCommanders([
      row({ position: 'Assistant Detachment Commander', full_name: 'Asst' }),
      row({ position: 'Supervisor', full_name: 'Sup' }),
      row({ position: null, full_name: 'Nobody' }),
    ])
    expect(m.has(DET)).toBe(false)
  })
  // Catches: naming a commander who has resigned / been dismissed (no longer on the roster) instead of the one in post.
  it('ignores a permanently-out commander and falls through to the next', () => {
    const m = pickDetachmentCommanders([
      row({ full_name: 'Out Cmdr', status: 'resigned', created_at: '2025-01-01T00:00:00Z' }),
      row({ full_name: 'In Post', created_at: '2026-03-01T00:00:00Z' }),
    ])
    expect(m.get(DET)).toBe('In Post')
    expect(pickDetachmentCommanders([row({ status: 'dismissed' })]).has(DET)).toBe(false)
  })
  // Catches: two commander rows producing a joined or random name instead of one (the earliest assignment, like roster-clusters).
  it('two commanders: the earliest assignment wins, one name', () => {
    const m = pickDetachmentCommanders([
      row({ full_name: 'Later', created_at: '2026-06-01T00:00:00Z' }),
      row({ full_name: 'Earlier', created_at: '2026-02-01T00:00:00Z' }),
    ])
    expect(m.get(DET)).toBe('Earlier')
  })
  it('no commander: the detachment is absent (the table prints "No commander set")', () => {
    expect(pickDetachmentCommanders([]).size).toBe(0)
  })
})

describe('withDetachmentCommanders', () => {
  const DET2 = '22222222-2222-4222-8222-222222222222'
  const fakeAdmin = (rows: unknown[], error: unknown = null) => {
    const q: any = { select: () => q, eq: () => q, in: () => q, order: () => q, range: async () => ({ data: rows, error, status: error ? 500 : 200 }) }
    return { from: () => q }
  }
  const sup = (detachment_id: string, name: string) => ({ detachment_id, position: 'Detachment Commander', created_at: '2026-01-02T00:00:00Z', employees: { full_name: name, status: 'on_duty' } })

  // Catches: one commander stamped on every row, a detachment-less guard getting somebody's commander, or a failed read printed as "No commander set".
  it('gives each row its own detachment commander, none to a guard with no detachment, and rejects on a read error', async () => {
    const rows = [{ detachmentId: DET, commanderName: null }, { detachmentId: DET2, commanderName: null }, { detachmentId: null, commanderName: null }]
    const out = await withDetachmentCommanders(fakeAdmin([sup(DET, 'Cmdr A'), sup(DET2, 'Cmdr B')]), rows)
    expect(out.map((r) => r.commanderName)).toEqual(['Cmdr A', 'Cmdr B', null])
    await expect(withDetachmentCommanders(fakeAdmin([], { message: 'boom' }), rows)).rejects.toThrow()
  })
})
