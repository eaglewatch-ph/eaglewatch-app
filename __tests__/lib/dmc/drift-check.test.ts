import { describe, it, expect, vi } from 'vitest'
import { aggregateDmc } from '@/lib/dmc/generate'
import { toLineItems } from '@/lib/dmc/line-items'
import { toDmcSnapshot } from '@/lib/dmc/snapshot'
import type { DmcShift } from '@/lib/dmc/types'

const buildDmcProps = vi.fn()
vi.mock('@/lib/dmc/render', () => ({ buildDmcProps: (...a: unknown[]) => buildDmcProps(...a) }))

import { runDmcDriftCheck } from '@/lib/dmc/drift-check'

const agg = (shift: DmcShift) => aggregateDmc([{
  guard_id: 'g1', detachment_id: 'd1', work_date: '2026-05-01', hours_rendered: 12, hours_worked: 12,
  status: 'present', is_extension: false, shift,
  employees: { guard_code: 'EWI-001', first_name: 'Juan', middle_name: 'D', last_name: 'Reyes', shift: null },
}], ['2026-05-01'])

// Answers only the selected columns, as PostgREST does.
function client(renderProps: unknown) {
  const doc: Record<string, unknown> = {
    detachment_id: 'd1', period_code: '2026-05', period_type: 'payroll', period_start: '2026-05-01', period_end: '2026-05-01',
    render_props: renderProps,
  }
  const items = toLineItems('doc-1', agg('DS').guards)
  return {
    from: (table: string) => ({
      select: (columns: string) => ({
        eq: () => table === 'dmc_documents'
          ? { maybeSingle: async () => ({ data: { ...doc, render_props: columns.includes('render_props') ? doc.render_props : undefined } }) }
          : { order: async () => ({ data: items }) },
      }),
    }),
  }
}

describe('runDmcDriftCheck', () => {
  // The line items hold no per-date shift: without the frozen copy a date moved from Day to Night reads as in sync.
  it('compares the shifts of the frozen chart against the live ones', async () => {
    buildDmcProps.mockResolvedValue({ aggregate: agg('NS') })
    const frozen = toDmcSnapshot({
      title: 'Demo', rev: 'REV 00', branchName: 'Demo Store', storeGroup: '1', cluster: '', periodCode: '2026-05',
      periodStartLabel: 'May 1', periodEndLabel: 'May 1', dates: ['2026-05-01'], guards: agg('DS').guards,
      dailyTotals: { '2026-05-01': 12 }, preparedBy: '', reviewedBy: '', approvedBy: '',
    })
    const check = async (renderProps: unknown) => {
      const out = await runDmcDriftCheck(client(renderProps), 'doc-1')
      return out.kind === 'checked' ? out.check.report.changedGuardDays : out.kind
    }
    expect(await check(frozen)).toBe(1)
    expect(await check(null)).toBe(0)
  })
})
