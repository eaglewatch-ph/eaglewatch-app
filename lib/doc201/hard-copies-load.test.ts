import { describe, expect, it, vi } from 'vitest'
import { loadHardCopySites } from './hard-copies-load'
import { DOC201_FULL_SELECTION } from './doc-selection'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'
const row = (over: Record<string, unknown> = {}) => ({
  employee_id: 'g1', guard_name: 'Cruz, Alpha', guard_code: 'G1', detachment_id: A, detachment_name: 'Site A', doc_key: 'nbi_clearance', doc_label: 'NBI',
  record_id: 'r1', is_expired: false, hard_receipt_id: null, lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'none', promised_by: null, ...over,
})
const DETS = [{ id: A, name: 'Site A' }, { id: B, name: 'Site B' }, { id: C, name: 'Site C' }]
/** answers the projection RPC, the tagged-employee read and the detachment names read. */
function client(rows: unknown[]) {
  const rpc = vi.fn(async () => ({ data: rows, error: null }))
  const from = vi.fn((table: string) => ({
    select: () => {
      const data = table === 'detachments' ? DETS : []
      const q: any = { order: () => q, in: () => q, range: async () => ({ data, error: null, status: 200 }) }
      return q
    },
  }))
  return { rpc, from }
}
const TODAY = '2026-11-12'

describe('loadHardCopySites', () => {
  it('asks for hard_missing, keeps only the card rows (not expired, has a detachment), and builds the sites', async () => {
    const sb = client([row(), row({ employee_id: 'g2', is_expired: true }), row({ employee_id: 'g3', detachment_id: null })])
    const sites = await loadHardCopySites(sb, { today: TODAY, detachmentIds: null, selection: DOC201_FULL_SELECTION })
    expect(sb.rpc).toHaveBeenCalledTimes(1)
    expect(sb.rpc).toHaveBeenCalledWith('doc201_copy_status_list', { p_today: TODAY, p_detachment_id: null, p_filter: 'hard_missing' })
    expect(sites).toHaveLength(1)
    expect(sites[0].rows.map((r) => r.employeeId)).toEqual(['g1'])
  })
  it('one site narrows the RPC; several read everything and keep the chosen sites, plus a chosen site that owes nothing', async () => {
    const one = client([row()])
    await loadHardCopySites(one, { today: TODAY, detachmentIds: [A], selection: DOC201_FULL_SELECTION })
    expect(one.rpc).toHaveBeenCalledTimes(1)
    expect(one.rpc).toHaveBeenCalledWith('doc201_copy_status_list', expect.objectContaining({ p_detachment_id: A }))

    const many = client([row(), row({ employee_id: 'g2', detachment_id: B, detachment_name: 'Site B' }), row({ employee_id: 'g3', detachment_id: C, detachment_name: 'Site C' })])
    const sites = await loadHardCopySites(many, { today: TODAY, detachmentIds: [A, B, '44444444-4444-4444-8444-444444444444'], selection: DOC201_FULL_SELECTION })
    expect(many.rpc).toHaveBeenCalledTimes(1)
    expect(many.rpc).toHaveBeenCalledWith('doc201_copy_status_list', expect.objectContaining({ p_detachment_id: null }))
    expect(sites.map((s) => s.detachmentName).sort()).toEqual(['Site A', 'Site B'])

    const empty = await loadHardCopySites(client([row()]), { today: TODAY, detachmentIds: [A, C], selection: DOC201_FULL_SELECTION })
    expect(empty.map((s) => [s.detachmentName, s.counts.owed])).toEqual([['Site A', 1], ['Site C', 0]])
  })
  it('throws a failed projection read instead of printing a pack without the need', async () => {
    const bad = { rpc: vi.fn(async () => ({ data: null, error: { code: 'XX000' } })), from: vi.fn() }
    await expect(loadHardCopySites(bad, { today: TODAY, detachmentIds: null, selection: DOC201_FULL_SELECTION })).rejects.toEqual({ code: 'XX000' })
  })
  it('a payload that is not an array fails closed', async () => {
    const odd = { rpc: vi.fn(async () => ({ data: { rows: [] }, error: null })), from: vi.fn() }
    await expect(loadHardCopySites(odd, { today: TODAY, detachmentIds: null, selection: DOC201_FULL_SELECTION })).rejects.toThrow('expected a JSON array')
  })
})
