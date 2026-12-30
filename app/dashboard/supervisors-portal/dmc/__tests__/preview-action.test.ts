// #535: the supervisors' draft DMC action renders a site's hours, so it must refuse before reading anything the caller may not see.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

const SITE = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000009'
let fake: ReturnType<typeof fakeSupabase>
const requireSupervisorOrAdmin = vi.hoisted(() => vi.fn())
const buildDmcProps = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('@/lib/dmc/render', () => ({ buildDmcProps, renderDmcBuffer: async () => Buffer.from('pdf'), DmcSourceReadError: class extends Error {} }))

import { previewSupervisorDmc } from '../actions'

const input = { detachmentId: SITE, periodStart: '2026-06-01', periodEnd: '2026-06-15' }
function arrange(period: object | null) {
  fake = fakeSupabase({ tables: {
    detachments: { select: { data: { id: SITE, batch_id: 'b1', status: 'operational', end_date: null, client_id: 'c1' } } },
    clients: { select: { data: { name: 'Sample Client' } } },
    payroll_periods: { select: { data: period } },
  } })
}

beforeEach(() => {
  requireSupervisorOrAdmin.mockReset().mockResolvedValue({ userId: 'u1', detachmentIds: [SITE] })
  buildDmcProps.mockReset().mockResolvedValue({ props: {} })
  arrange({ period_code: '2026-11' })
})

describe('previewSupervisorDmc', () => {
  // Failure: the button renders nothing, or renders it as a finished, signed-looking DMC.
  it('renders the period of the site\'s own batch, watermarked and unsigned', async () => {
    expect(await previewSupervisorDmc(input)).toEqual({ ok: true, data: { base64: Buffer.from('pdf').toString('base64') } })
    expect(buildDmcProps.mock.calls[0][1]).toMatchObject({ periodType: 'payroll', watermark: 'PREVIEW — not final', preparedBy: '', reviewedBy: '', approvedBy: '' })
    expect(fake.calls.find((c) => c.table === 'payroll_periods')!.filters).toEqual(expect.arrayContaining(
      [['eq', 'batch_id', 'b1'], ['eq', 'start_date', '2026-06-01'], ['eq', 'end_date', '2026-06-15']]))
  })

  // Failure: a supervisor prints another supervisor's site.
  it('refuses a site outside the caller\'s scope before any read', async () => {
    expect(await previewSupervisorDmc({ ...input, detachmentId: OTHER })).toEqual({ ok: false, error: "This store isn't one of yours." })
    expect(fake.calls).toHaveLength(0)
    expect(buildDmcProps).not.toHaveBeenCalled()
  })

  // Failure: a hand-made range prints a chart that looks like a payroll period's.
  it('refuses dates that are not a period of the site', async () => {
    arrange(null)
    expect(await previewSupervisorDmc(input)).toEqual({ ok: false, error: 'These dates are not a payroll period of this store.' })
    expect(buildDmcProps).not.toHaveBeenCalled()
  })

  // Failure: the action swallows the gate's denial and reads anyway.
  it('lets the gate\'s denial throw, with no read', async () => {
    requireSupervisorOrAdmin.mockRejectedValue(new Error('Forbidden'))
    await expect(previewSupervisorDmc(input)).rejects.toThrow('Forbidden')
    expect(fake.calls).toHaveLength(0)
  })
})
