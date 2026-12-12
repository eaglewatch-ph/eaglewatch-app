// lib/dashboard/__tests__/sas-do-overdue.test.ts
//
// The "SAs DO Overdue" card must open the Sound-off TAB (securityassistant/
// soundoff), pre-filtered to the clicked SA. The legacy /dashboard/reports/
// sa-soundoff page lists only the VIEWER's own submissions, so an admin who
// clicked an overdue SA used to land on their own empty list.
import { describe, it, expect, vi } from 'vitest'

const SA_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SA_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-05' }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const result = table === 'employees'
        ? {
            data: [
              { id: SA_A, full_name: 'Ana Overdue', first_name: null, last_name: null, status: 'on_duty' },
              { id: SA_B, full_name: 'Berto Overdue', first_name: null, last_name: null, status: 'off_duty' },
            ],
            error: null,
          }
        : { data: [], error: null } // nobody filed a day-off -> everyone overdue
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res(result)
          : () => chain,
      })
      return chain
    },
  })),
}))

import { getSasDoOverdueData } from '../actions/sas-do-overdue'
import { SOUNDOFF_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

describe('getSasDoOverdueData hrefs', () => {
  it('each row opens the Sound-off tab filtered to that SA', async () => {
    const card = await getSasDoOverdueData()
    expect(card.items?.map((i) => i.href)).toEqual([
      `${SOUNDOFF_PATH}?sa_id=${SA_A}`,
      `${SOUNDOFF_PATH}?sa_id=${SA_B}`,
    ])
  })

  it('"View all" opens the unfiltered Sound-off tab', async () => {
    const card = await getSasDoOverdueData()
    expect(card.viewAllHref).toBe(SOUNDOFF_PATH)
  })

  it('never links to the legacy viewer-only /sa-soundoff list', async () => {
    const card = await getSasDoOverdueData()
    for (const href of [card.viewAllHref, ...(card.items ?? []).map((i) => i.href)]) {
      expect(href).not.toMatch(/\/reports\/sa-soundoff/)
    }
  })
})
