// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Synthetic data only. The page's own job here: say so when the expired-201 history did not load, instead of silently blank rows.
const h = vi.hoisted(() => ({ loadKpiAppFill: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/deployment-stats/kpi-fill-load', () => h)
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-11' }))
vi.mock('@/lib/deployment-stats/kpi-table', () => ({ buildKpiTable: () => ({}) }))
vi.mock('@/components/admin/deployment-stats/KpiTableView', () => ({ KpiTableView: () => <div data-testid="table" /> }))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }))

beforeEach(() => {
  h.loadKpiAppFill.mockReset().mockResolvedValue({ partial: false })
})

describe('Departmental KPIs page', () => {
  it('a partial fill (expired-201 history not read) says the Expired 201 rows are blank', async () => {
    h.loadKpiAppFill.mockResolvedValue({ partial: true })
    expect(await render()).toContain('the Expired 201 rows are blank')
  })

  it('a complete fill shows no such notice', async () => {
    expect(await render()).not.toContain('Expired 201')
  })
})
