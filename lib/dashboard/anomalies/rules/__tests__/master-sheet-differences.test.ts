import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/master-sheet/read', () => ({ countOpenDifferences: vi.fn(), loadLastChecks: vi.fn() }))
import { countOpenDifferences, loadLastChecks } from '@/lib/master-sheet/read'
import { masterSheetDifferencesRule } from '../master-sheet-differences'
import { ANOMALY_RULES } from '../../registry'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const check = (check_outcome: 'ok' | 'failed') => ({ id: 'c1', started_at: '2026-11-27T22:00:00Z', check_outcome, published_at: check_outcome === 'ok' ? '2026-11-27T22:01:00Z' : null, error: null, error_kind: null })
const ctx = { supabase: {} as never, today: '2026-11-27' }
const TOOLS = '/dashboard/admin/clients/detachments/maintenance/master-sheet?tab=differences'
const IDOF = '/dashboard/admin/clients/idof/sheet-vs-idof'
const access = (restrictions: string[] = []): AdminAccess => ({
  isActive: true, userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set(restrictions),
})

describe('masterSheetDifferencesRule', () => {
  beforeEach(() => vi.mocked(loadLastChecks).mockResolvedValue({ latest: check('ok'), lastOk: check('ok') }))
  it('is registered', () => expect(ANOMALY_RULES).toContain(masterSheetDifferencesRule))

  it('reports "could not check", never "clear", when the read fails', async () => {
    vi.mocked(countOpenDifferences).mockRejectedValueOnce(new Error('boom'))
    expect(await masterSheetDifferencesRule.compute(ctx)).toMatchObject({ unavailable: true, count: 0 })
  })

  it('a headcount-only result links to the IDOF tab, not the Tools page', async () => {
    vi.mocked(countOpenDifferences).mockResolvedValueOnce({ tools: 0, idof: 4 })
    const r = await masterSheetDifferencesRule.compute(ctx)
    expect(r).toMatchObject({ count: 4, severity: 'warn', drillHref: IDOF })
    expect(r.items.map((i) => i.href)).toEqual([IDOF])
  })

  it('both kinds give two links, Tools first; no differences gives no card', async () => {
    vi.mocked(countOpenDifferences).mockResolvedValueOnce({ tools: 1, idof: 2 })
    const r = await masterSheetDifferencesRule.compute(ctx)
    expect(r.items.map((i) => i.href)).toEqual([TOOLS, IDOF])
    vi.mocked(countOpenDifferences).mockResolvedValueOnce({ tools: 0, idof: 0 })
    expect(await masterSheetDifferencesRule.compute(ctx)).toMatchObject({ count: 0, severity: 'ok', items: [] })
  })

  it('no differences before any check has published, or while the latest check failed, is "could not check", never "clear"', async () => {
    vi.mocked(countOpenDifferences).mockResolvedValue({ tools: 0, idof: 0 })
    vi.mocked(loadLastChecks).mockResolvedValueOnce({ latest: null, lastOk: null })
    expect(await masterSheetDifferencesRule.compute(ctx)).toMatchObject({ unavailable: true, count: 0 })
    vi.mocked(loadLastChecks).mockResolvedValueOnce({ latest: check('failed'), lastOk: check('ok') })
    expect(await masterSheetDifferencesRule.compute(ctx)).toMatchObject({ unavailable: true, count: 0 })
  })

  it('is hidden from an admin whose Clients access is restricted (the pages it links to would refuse them)', () => {
    expect(masterSheetDifferencesRule.visibleWhen?.(access())).toBe(true)
    expect(masterSheetDifferencesRule.visibleWhen?.(access(['operations:clients:all']))).toBe(false)
  })
})
