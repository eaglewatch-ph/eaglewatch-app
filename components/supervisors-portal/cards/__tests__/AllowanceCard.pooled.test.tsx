import { describe, it, expect, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
const h = vi.hoisted(() => ({ rows: [] as unknown[] }))
vi.mock('@/lib/allowance/cross-detachment', () => ({ getCrossDetachmentAllowance: async () => ({ rows: h.rows }) }))
vi.mock('@/components/dashboard/CardShell', async () => {
  const { createElement: e } = await import('react')
  return { CardShell: ({ heroNum, children }: { heroNum: string; children?: unknown }) => e('div', null, e('span', { 'data-testid': 'hero' }, heroNum), children as never) }
})
import AllowanceCard from '../AllowanceCard'

const POOLED = { kind: 'main-pooled', subCount: 1, members: [], pooled: { ds_count: 1, ns_count: 1 }, included: [], included_total: 2700, actual_client: 2700, actual_agency: null }
const rows = [
  { detachment_id: 'omega', total_actual: 2700, own_total_actual: null, pool: POOLED },                                              // the main: pooled total, nothing typed on it
  { detachment_id: 's36', total_actual: null, own_total_actual: 2700, pool: { kind: 'counted-on-main', mainId: 'omega', mainName: 'Omega', own_total_actual: 2700 } },
  { detachment_id: 'ub', total_actual: null, own_total_actual: null, pool: { kind: 'counted-on-main', mainId: 'omega', mainName: 'Omega', own_total_actual: null } },
]
const hero = async (detachmentIds: string[]) => {
  cleanup(); h.rows = rows
  render(await AllowanceCard({ ctx: { employeeId: 'dc', detachmentIds } as never }))
  return screen.getByTestId('hero').textContent
}
describe('My Allowance card on a pool (E-R1)', () => {
  it('full pool in scope: ₱2,700 once (not ₱5,400)', async () => { expect(await hero(['omega', 's36', 'ub'])).toMatch(/^₱2,700\.00$/) })
  it('main only in scope: nothing was typed on the viewer\'s main row -> ₱0', async () => { expect(await hero(['omega'])).toMatch(/^₱0\.00$/) })
  it('sub only in scope: the ₱2,700 typed on that sub', async () => { expect(await hero(['s36'])).toMatch(/^₱2,700\.00$/) })
  it('a row from an older payload (no own_total_actual property) keeps the legacy total', async () => {
    cleanup(); h.rows = [{ detachment_id: 'x', total_actual: 1500 }]
    render(await AllowanceCard({ ctx: { employeeId: 'dc', detachmentIds: ['x'] } as never }))
    expect(screen.getByTestId('hero').textContent).toMatch(/1,500\.00/)
  })
})
