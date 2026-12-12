// readOne (apply-stored.ts): a request that never reached the server resolves { data: null, error: null, status: 0 }. That is
// `error`, never `missing` — "missing" tells a caller the row does not exist and sends a decision down the wrong branch.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { sa_payroll: { correction_applied: 'x' } } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { readOne } from '@/lib/sa-payroll/corrections/apply-stored'

const admin = (res: unknown) => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => res }) }) }) }) as never

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('readOne', () => {
  it('a LOST read (status 0, no error) is error, not missing', async () => {
    expect(await readOne(admin({ data: null, error: null, status: 0 }), 't', 'id', [['id', 'x']])).toEqual({ state: 'error' })
  })
  it('a returned error is error', async () => {
    expect(await readOne(admin({ data: null, error: { code: 'XX000' }, status: 500 }), 't', 'id', [['id', 'x']])).toEqual({ state: 'error' })
  })
  it('a genuine empty answer is still missing and a row is still ok', async () => {
    expect(await readOne(admin({ data: null, error: null, status: 200 }), 't', 'id', [['id', 'x']])).toEqual({ state: 'missing' })
    expect(await readOne(admin({ data: { id: 'x' }, error: null, status: 200 }), 't', 'id', [['id', 'x']])).toEqual({ state: 'ok', row: { id: 'x' } })
  })
})
