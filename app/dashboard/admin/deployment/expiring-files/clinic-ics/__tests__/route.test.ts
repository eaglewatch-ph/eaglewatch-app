import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  world: vi.fn(),
  episodes: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => undefined }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/doc201/medical-reader', () => ({ loadMedicalWorldState: h.world }))
vi.mock('@/lib/doc201/clinic-planner-server', () => ({ loadClinicEpisodes: h.episodes }))
vi.mock('@/lib/doc201/freshness-labels', () => ({ basisLine: () => null }))

import { GET } from '../route'

beforeEach(() => {
  h.world.mockReset().mockResolvedValue({
    monthlyCohorts: [
      { month: '2026-11', count: 40, perType: { medical_cert: 25, chest_xray: 15 } },
      { month: '2026-12', count: 10, perType: { chest_xray: 10 } },
    ],
    medicalFreshness: [],
    newestAsOf: null,
  })
  h.episodes.mockReset().mockResolvedValue({
    backlog: 99,
    cohorts: [{ month: '2026-11', count: 31 }, { month: '2026-12', count: 0 }],
  })
})

describe('clinic-ics GET (the calendar uses the planner\'s unit)', () => {
  it('headlines distinct guards, keeps the per-document split, and skips a month with no new guards', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    const body = (await res.text()).replace(/\r\n[ \t]/g, '')
    expect(body).toContain('SUMMARY:APE/Chest PA clinic month — 31 guards due')
    expect(body).not.toContain('40 guards')
    expect(body).toContain('Documents due: APE 25\\, Chest PA 15.')
    expect(body.match(/BEGIN:VEVENT/g)).toHaveLength(1) // December: documents due, no new guards
  })

  it('answers 503 rather than printing document counts as guards when the guard read fails', async () => {
    h.episodes.mockResolvedValue(null)
    const res = await GET()
    expect(res.status).toBe(503)
  })
})
