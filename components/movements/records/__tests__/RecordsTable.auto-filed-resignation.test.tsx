// components/movements/records/__tests__/RecordsTable.auto-filed-resignation.test.tsx
//
// Catches: the Records table menu offering Change status / Delete (or Edit to a viewer who cannot act) on a Resignation the nightly run
// filed: buttons that offer what the database row guard refuses (#2607, owner ruling "hide the button").

import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/supabase/client', () => {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'order', 'in']) q[m] = () => q
  q.maybeSingle = async () => ({ data: null })
  q.then = (cb: (r: { data: unknown[] }) => unknown) => cb({ data: [] })
  return { createClient: () => ({ from: () => q }) }
})
const nav = vi.hoisted(() => ({ isPhone: false, writeParams: vi.fn() }))
vi.mock('@/lib/use-table-view', () => ({ useListView: () => ({ view: nav.isPhone ? 'cards' : 'table', setView: vi.fn(), isPhone: nav.isPhone }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: nav.writeParams }) }))

import RecordsTable from '../RecordsTable'
import type { Row } from '@/lib/movements/types'
import { RESIGNATION_SWEEP_NOTES_PREFIX } from '@/lib/movements/system-filed'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

afterEach(() => { cleanup(); nav.isPhone = false; nav.writeParams.mockClear() })

const autoFiled = {
  id: 'm-res', movement_type: 'resigned', guard_id: 'g1', guard_name: 'Juan Dela Cruz', guard_code: 'EW-001', guard_position: 'Guard',
  detachment_id: 'd1', detachment_name: 'Main Gate', effective_date: '2026-11-30', expected_return: null,
  notes: `${RESIGNATION_SWEEP_NOTES_PREFIX} (2026-11-30)`, reviewer_notes: null, review_status: 'pending', created_at: '2026-12-01T00:00:00Z',
  supervisor_name: '', reviewed_at: null, reviewer_name: null, submitted_by: SYSTEM_ACTOR_ID,
} as unknown as Row

async function menu(extra: Record<string, unknown>) {
  const u = userEvent.setup()
  render(<RecordsTable rows={[autoFiled]} currentSort={{ key: 'movement', dir: 'asc' } as never} isSuperAdmin canEdit today="2026-12-01" {...extra} />)
  await u.click(screen.getByRole('button', { name: /actions$/ }))
  return screen.queryAllByRole('menuitem').map((i) => i.textContent ?? '')
}

describe('<RecordsTable> auto-filed Resignation actions', () => {
  it('an allowed viewer keeps Edit and the read items; no Change status / Delete', async () => {
    expect(await menu({ canActOnAutoFiledResignation: true })).toEqual(['Edit record', 'Copy details'])
  })

  it('a viewer who cannot act (the flag absent) gets no write item, not even Edit', async () => {
    expect(await menu({})).toEqual(['Copy details'])
  })
})

describe('<RecordsTable> phone cards', () => {
  it('a phone picks a sort that lands in the same URL param the headers write (server orders the page)', async () => {
    // Catches: phone users with no way to sort the Records cards.
    nav.isPhone = true
    render(<RecordsTable rows={[autoFiled]} currentSort={null} isSuperAdmin canEdit paramPrefix="mv_" today="2026-12-01" />)
    await userEvent.setup().selectOptions(screen.getByRole('combobox', { name: 'Sort rows' }), 'start_date:desc')
    const sp = new URLSearchParams()
    ;(nav.writeParams.mock.calls[0][0] as (p: URLSearchParams) => void)(sp)
    expect(sp.get('mv_sort')).toBe('start_date:desc')
  })
})
