import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failures caught: (1) a failed head count / page read rendered the permanent-out record as empty or short with no warning;
// (2) paging on full_name alone repeats or drops people who share a name across pages (h17); (3) a failed allowance / assignment / status-audit
// read rendered every row with blank Allowance / Position / Date out cells, which reads as "none received".
const orders: string[] = []
const state = { countError: null as unknown, allowanceError: null as unknown }
const EMP = { id: 'e1', full_name: 'Synthetic Person', guard_code: 'G-1', status: 'resigned', detachment_id: null, detachments: null }
const builder = (table: string) => {
  let head = false
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'in', 'range']) b[m] = (_a?: unknown, opts?: { head?: boolean }) => { if (opts?.head) head = true; return b }
  b.order = (col: string) => { orders.push(col); return b }
  b.then = (resolve: (r: unknown) => unknown) =>
    resolve(
      head ? { count: state.countError ? null : 1, error: state.countError }
      : table === 'employees' ? { data: [EMP], error: null }
      : table === 'detachment_supervisor_allowance' && state.allowanceError ? { data: null, error: state.allowanceError }
      : { data: [], error: null },
    )
  return b
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => builder(t) }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('@/components/status/EmployeeStatusPill', () => ({ default: () => null }))

import PermanentOutTab from '../PermanentOutTab'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  orders.length = 0
  state.countError = null
  state.allowanceError = null
})

describe('PermanentOutTab', () => {
  it('a failed head count shows the load-failed panel, not an empty record', async () => {
    state.countError = { code: '57014' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
  })

  it('a failed allowance read shows the load-failed panel, not blank Allowance cells', async () => {
    state.allowanceError = { code: '57014', message: 'timeout' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Synthetic Person')
  })

  it('pages on full_name with a unique id tiebreak', async () => {
    await PermanentOutTab({ page: 1 })
    expect(orders.slice(0, 2)).toEqual(['full_name', 'id'])
  })
})
