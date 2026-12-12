import { describe, expect, it, vi } from 'vitest'
import { shapeDueByMonth } from './due-by-month'

// loadMedicalWorldState also reads freshness; that read is irrelevant to the two figures compared here.
vi.mock('./read', () => ({
  getDoc201Freshness: async () => ({ newestImport: null, perType: {} }),
}))
vi.mock('./freshness', () => ({ freshnessFor: () => [] }))

import { loadMedicalWorldState, medicalCapacityInputs, MEDICAL_HORIZON_MONTHS } from './medical-reader'

const TODAY = '2026-11-06'
// Mixed medical + non-medical rows across overdue and several future months.
const RPC_ROWS = [
  { month: 'overdue', doc_key: 'medical_cert', due_count: '1100' },
  { month: 'overdue', doc_key: 'chest_xray', due_count: '1191' },
  { month: 'overdue', doc_key: 'nbi_clearance', due_count: '400' },
  { month: '2026-11', doc_key: 'medical_cert', due_count: '226' },
  { month: '2026-11', doc_key: 'police_clearance', due_count: '70' },
  { month: '2026-12', doc_key: 'chest_xray', due_count: '120' },
  { month: '2027-03', doc_key: 'medical_cert', due_count: '5' },
  { month: '2027-03', doc_key: 'lesc', due_count: '9' },
]

/** Just enough supabase: the RPC, and document_types (empty, so the detachment / pending reads short-circuit). */
function fakeSupabase() {
  return {
    rpc: async () => ({ data: RPC_ROWS, error: null }),
    from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }),
  }
}

describe('medicalCapacityInputs', () => {
  it('matches loadMedicalWorldState\'s overdue + monthlyCohorts byte for byte', async () => {
    const world = await loadMedicalWorldState(fakeSupabase(), TODAY)
    const shaped = shapeDueByMonth(
      RPC_ROWS.map((r) => ({ month: r.month, doc_key: r.doc_key, due_count: Number(r.due_count) })),
      TODAY,
      MEDICAL_HORIZON_MONTHS,
    )
    const derived = medicalCapacityInputs(shaped)
    expect(JSON.stringify(derived.overdue)).toBe(JSON.stringify(world.overdue))
    expect(JSON.stringify(derived.monthlyCohorts)).toBe(JSON.stringify(world.monthlyCohorts))
  })

  it('counts only the medical keys and zero-fills the horizon', () => {
    const shaped = shapeDueByMonth(
      RPC_ROWS.map((r) => ({ month: r.month, doc_key: r.doc_key, due_count: Number(r.due_count) })),
      TODAY,
      MEDICAL_HORIZON_MONTHS,
    )
    const { overdue, monthlyCohorts } = medicalCapacityInputs(shaped)
    expect(overdue.total).toBe(2291) // NBI's 400 excluded
    expect(monthlyCohorts).toHaveLength(MEDICAL_HORIZON_MONTHS)
    expect(monthlyCohorts.find((m) => m.month === '2026-11')?.count).toBe(226) // police clearance excluded
    expect(monthlyCohorts.find((m) => m.month === '2027-01')?.count).toBe(0)
  })
})
