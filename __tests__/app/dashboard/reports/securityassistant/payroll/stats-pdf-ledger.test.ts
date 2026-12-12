// The stats PDF route: an SA whose ledger source read failed is "—" (not 0h) and left out of the totals; a settings fallback
// is called out; a complete read is unchanged.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const PERIOD = { id: 'p1', period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-15' }
const ROSTER = [
  { position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Ana', employee_type: 'sa' } },
  { position: 'Security Assistant', employees: { id: 'sa-2', full_name: 'Ben', employee_type: 'sa' } },
]
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (t: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'order']) q[m] = () => q
      q.maybeSingle = async () => ({ data: t === 'payroll_periods' ? PERIOD : null, error: null })
      q.then = (res: (v: unknown) => unknown) => res({ data: t === 'detachment_supervisors' ? ROSTER : [], error: null, status: 200 })
      return q
    },
  })),
}))
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ resolveSaViewer: vi.fn(async () => ({ elevated: true })) }))
vi.mock('@/lib/sa-payroll/window-dmc', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/window-dmc')>()),
  loadWindowDmcsBySa: vi.fn(async () => ({ ok: true, bySa: new Map() })),
}))
const loadLedgers = vi.fn()
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({ loadSaPayrollLedgersForPeriodChecked: (...a: unknown[]) => loadLedgers(...a) }))
// Real totals mapping, minimal ledger shape: 600 worked / 60 idle / 30 OT minutes, one duty.
vi.mock('@/lib/sa-payroll/stats', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/stats')>()),
  ledgerToKpis: () => ({
    workedMins: 600, regularMins: 570, otMins: 30, activeMins: 540, idleMins: 60, idlePct: 10, bucketMins: { mcdo: 0, operation: 0, admin: 0 },
    dutyCount: 1, dayOffCount: 0, dayOffWorkMins: 0, coverupCount: 0, coverupMins: 0, openDutyCount: 0,
  }),
}))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: vi.fn(async () => Buffer.from('pdf')) }))
vi.mock('@/lib/dashboard/export/pdf/SaPayrollStatsPdf', () => ({ SaPayrollStatsPdf: () => null }))
vi.mock('@/lib/pdf/error-response', () => ({ pdfErrorResponse: (_p: string, e: unknown) => { throw e } }))

import { GET } from '@/app/dashboard/reports/securityassistant/payroll/stats/export-pdf/route'
import { renderToBuffer } from '@react-pdf/renderer'

type PdfProps = { rows: Array<Record<string, unknown>>; totalsNote: string; warning?: string }
const render = async (): Promise<PdfProps> => {
  expect((await GET(new Request('http://x/stats/export-pdf?period=p1'))).status).toBe(200)
  return ((renderToBuffer as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as { props: PdfProps }).props
}
const result = (over: { incompleteSaIds?: string[]; settingsFallback?: boolean } = {}) => async (_c: unknown, a: { saIds: string[] }) => ({
  ledgers: new Map(a.saIds.map((id) => [id, {}])), incompleteSaIds: over.incompleteSaIds ?? [], settingsFallback: over.settingsFallback ?? false,
})

beforeEach(() => { loadLedgers.mockReset(); loadLedgers.mockImplementation(result()) })

describe('stats PDF - ledger reads', () => {
  it('complete read: real figures for every SA, totals sum them, no warning', async () => {
    const p = await render()
    expect(p.rows.map((r) => [r.name, r.worked, r.idlePct, r.duties])).toEqual([['Ana', '10h', 10, 1], ['Ben', '10h', 10, 1]])
    expect(p.totalsNote).toBe('Worked 20h · OT 1h · Idle 10%')
    expect(p.warning).toBeUndefined()
  })

  it('an SA whose ledger read was incomplete: every figure "—" (idlePct null), NOT 0h; totals count only the readable SA and say who was left out; warning line', async () => {
    loadLedgers.mockImplementation(result({ incompleteSaIds: ['sa-2'] }))
    const p = await render()
    expect(p.rows[0]).toMatchObject({ name: 'Ana', worked: '10h', duties: 1 })
    expect(p.rows[1]).toMatchObject({
      name: 'Ben', duties: '—', worked: '—', regular: '—', ot: '—', idle: '—', idlePct: null, dayOffs: '—', coverups: '—', incomplete: '—', status: 'Draft',
    })
    expect(p.totalsNote).toBe('Worked 10h · OT 30m · Idle 10% · 1 SA left out (hours unavailable)')
    expect(p.warning).toBe('Couldn\'t load hours for 1 of 2 SAs — shown as "—" and left out of the totals. Re-export once it loads.')
  })

  it('every SA incomplete: totals are "—", not a zero roll-up', async () => {
    loadLedgers.mockImplementation(result({ incompleteSaIds: ['sa-1', 'sa-2'] }))
    expect((await render()).totalsNote).toBe('Worked — · OT — · Idle —')
  })

  it('settings fell back to defaults: the PDF says so (figures use default thresholds)', async () => {
    loadLedgers.mockImplementation(result({ settingsFallback: true }))
    const p = await render()
    expect(p.warning).toBe("Using default settings — couldn't load payroll settings")
    expect(p.rows.map((r) => r.worked)).toEqual(['10h', '10h'])
  })
})
