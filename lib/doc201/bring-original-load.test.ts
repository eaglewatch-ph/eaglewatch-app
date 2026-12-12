import { describe, expect, it, vi } from 'vitest'
import { loadBringOriginalLines } from '@/lib/doc201/bring-original-load'

const row = (over: Record<string, unknown> = {}) => ({
  employee_id: 'g1', guard_name: 'Juan', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det', doc_key: 'nbi_clearance', doc_label: 'NBI', record_id: 'r1',
  hard_receipt_id: null, lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'none', promised_by: null, ...over,
})

describe('loadBringOriginalLines', () => {
  it('reads the hard_missing list of the one detachment in ONE call (the narrow RPC, never the full snapshot) and builds lines', async () => {
    const rpc = vi.fn(async () => ({ data: [row()], error: null }))
    const lines = await loadBringOriginalLines({ rpc }, { today: '2026-11-09', detachmentId: 'd1' })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('doc201_copy_status_list', { p_today: '2026-11-09', p_detachment_id: 'd1', p_filter: 'hard_missing' })
    expect(lines).toHaveLength(1)
    expect(lines[0].text).toBe('Bring original')
  })
  it('throws a failed read instead of printing a sheet without the need', async () => {
    const bad = { rpc: vi.fn(async () => ({ data: null, error: { code: 'XX000' } })) }
    await expect(loadBringOriginalLines(bad, { today: '2026-11-09' })).rejects.toEqual({ code: 'XX000' })
  })
  it('a payload that is not an array fails closed instead of printing an empty sheet', async () => {
    const odd = { rpc: vi.fn(async () => ({ data: null, error: null })) }
    await expect(loadBringOriginalLines(odd, { today: '2026-11-09' })).rejects.toThrow('expected a JSON array')
  })
})

describe('loadBringOriginalLines employee types', () => {
  // A client that answers the projection RPC and the employees lookup (one paged read of the tagged types).
  const client = (types: { id: string; employee_type: string | null }[]) => ({
    rpc: vi.fn(async () => ({ data: [row(), row({ employee_id: 'g2', guard_name: 'Ana' })], error: null })),
    from: vi.fn(() => ({ select: () => ({ in: (_c: string, kinds: string[]) => ({ order: () => ({ range: async () => ({ data: types.filter((t) => kinds.includes(t.employee_type ?? '')), error: null, status: 200 }) }) }) }) })),
  })
  it('attaches employee_type only when asked, so the chase-list PDFs pay no extra read', async () => {
    const sb = client([{ id: 'g1', employee_type: 'supervisor' }, { id: 'g2', employee_type: 'guard' }])
    const plain = await loadBringOriginalLines(sb, { today: '2026-11-09' })
    expect(plain.map((l) => l.employeeType)).toEqual([null, null])
    expect(sb.from).not.toHaveBeenCalled()
    const typed = await loadBringOriginalLines(sb, { today: '2026-11-09', withEmployeeTypes: true })
    expect(Object.fromEntries(typed.map((l) => [l.employeeId, l.employeeType]))).toEqual({ g1: 'supervisor', g2: null })
  })
})
