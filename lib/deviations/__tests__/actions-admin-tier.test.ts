import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// The reason / For Discipline actions admit the ADMIN TIER (admin / super_admin /
// department_manager) or the sa / supervisor role. Every profile below omits
// the injected 'admin' role, so a site that reverts to roles.includes('admin')
// refuses the DM-only / Super-only case and these tests go red.
// approveDeviation is narrower (owner 2026-12-21): the admin tier holding view + edit on reports-sa only, and a denial throws.

let roles: string[] = []
// Restriction keys ('classification:section:action') of the admin matrix; the one classification below is 'deployment'.
let restrictions: string[] = []
const rpc = vi.fn()
const revalidatePath = vi.hoisted(() => vi.fn())

vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'user-1' }) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: async () => roles }))
vi.mock('@/lib/admin-rbac/access', async (orig) => {
  const actual = await orig<typeof import('@/lib/admin-rbac/access')>()
  return {
    ...actual,
    getAdminAccess: async () => ({
      userId: 'user-1',
      roles,
      isActive: true,
      isSuperAdmin: roles.includes('super_admin'),
      isDepartmentManager: roles.includes('department_manager'),
      isAdmin: roles.some((r) => ['admin', 'super_admin', 'department_manager'].includes(r)),
      classifications: ['deployment'],
      managerClassifications: [],
      restrictions: new Set(restrictions),
    }),
  }
})
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: (...a: unknown[]) => rpc(...a) }),
}))

import { recordDeviationReason, markForDiscipline, approveDeviation } from '@/lib/deviations/actions'

const payload = { deviationKey: 'k1', guardId: 'g-1', detachmentId: 'd-1', rowDate: '2026-10-01', clientKind: 'mcdonalds' as const }
const RPC_OK = { data: [{ id: 'a-1', guard_id: 'g-db' }], error: null }

const calls: Array<[string, (() => Promise<{ ok: true } | { error: string }>)]> = [
  ['recordDeviationReason', () => recordDeviationReason(payload, 'because')],
  ['markForDiscipline', () => markForDiscipline(payload)],
  ['approveDeviation', () => approveDeviation(payload, 'because')],
]

const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

beforeEach(() => {
  rpc.mockReset(); rpc.mockResolvedValue(RPC_OK); revalidatePath.mockClear(); roles = []; restrictions = []
  consoleError.mockClear()
})

describe.each(calls)('%s — admin tier', (_name, call) => {
  it.each([[['department_manager']], [['super_admin']], [['admin']]])('admits %j (no other role)', async (r) => {
    roles = r
    expect(await call()).toEqual({ ok: true })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0][0]).toBe('record_deviation_action')
  })

  it.each([[['guard']], [[]], [['discipline_officer']]])('refuses %j', async (r) => {
    roles = r
    // approveDeviation throws a denial; the other two return an error result.
    const out = await call().catch((e: unknown) => ({ error: String(e) }))
    expect(out).toHaveProperty('error')
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('approveDeviation — admin tier with view + edit on reports-sa only', () => {
  // Catches: an SA or supervisor approving a deviation (their own justification included) through the server action.
  it.each([['supervisor'], ['sa']])('throws for a %s and never reaches the database', async (r) => {
    roles = [r]
    await expect(approveDeviation(payload, 'ok')).rejects.toThrow(/Forbidden/)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('throws for an SA who also holds supervisor', async () => {
    roles = ['sa', 'supervisor']
    await expect(approveDeviation(payload, 'ok')).rejects.toThrow(/Forbidden/)
    expect(rpc).not.toHaveBeenCalled()
  })
  // Catches: a read-only or write-restricted admin classification approving.
  it.each([['deployment:reports-sa:write'], ['deployment:reports-sa:all'], ['deployment:reports-sa:read']])(
    'throws for a plain admin restricted by %s',
    async (key) => {
      roles = ['admin']
      restrictions = [key]
      await expect(approveDeviation(payload, 'ok')).rejects.toThrow(/Forbidden/)
      expect(rpc).not.toHaveBeenCalled()
    },
  )
  it('admits a plain admin whose classification has no reports-sa restriction', async () => {
    roles = ['admin']
    restrictions = ['deployment:payroll:write']
    expect(await approveDeviation(payload, 'ok')).toEqual({ ok: true })
  })
  it('asks for the reason after the gate', async () => {
    roles = ['admin']
    expect(await approveDeviation(payload, '   ')).toEqual({ error: 'Approval reason is required.' })
  })
})

describe('recordDeviationReason / markForDiscipline — sa and supervisor are admitted', () => {
  it.each([['sa'], ['supervisor']])('%s', async (r) => {
    roles = [r]
    expect(await recordDeviationReason(payload, 'x')).toEqual({ ok: true })
    expect(await markForDiscipline(payload)).toEqual({ ok: true })
  })
})

describe('record_deviation_action RPC call', () => {
  it.each([
    ['recordDeviationReason', () => recordDeviationReason(payload, '  because  '), 'reason', 'because'],
    ['markForDiscipline', () => markForDiscipline(payload), 'for_discipline', null],
    ['approveDeviation', () => approveDeviation(payload, ' ok '), 'approved', 'ok'],
  ] as const)('%s sends key / detachment / rowDate / guard / clientKind and the trimmed reason', async (_n, call, actionType, reason) => {
    roles = ['admin']
    expect(await call()).toEqual({ ok: true })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('record_deviation_action', {
      p_deviation_key: 'k1',
      p_detachment_id: 'd-1',
      p_row_date: '2026-10-01',
      p_guard_id: 'g-1',
      p_client_kind: 'mcdonalds',
      p_action_type: actionType,
      p_reason: reason,
    })
  })

  it('sends the client kind of the page (planet-sports) and a null guard for a guard-less row', async () => {
    roles = ['sa']
    await markForDiscipline({ ...payload, guardId: null, clientKind: 'planet-sports', deviationKey: 'unmanned:x' })
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_guard_id: null, p_client_kind: 'planet-sports', p_deviation_key: 'unmanned:x' })
  })

  it('never sends category / kind / submitted_by (the database derives them)', async () => {
    roles = ['sa']
    await markForDiscipline({ ...payload, category: 'uir', kind: 'x', submitted_by: 'evil' } as never)
    const args = rpc.mock.calls[0][1]
    expect(Object.keys(args).sort()).toEqual([
      'p_action_type', 'p_client_kind', 'p_detachment_id', 'p_deviation_key', 'p_guard_id', 'p_reason', 'p_row_date',
    ])
  })

  it('revalidates the per-employee pages with the guard the RPC RETURNED, not the client hint', async () => {
    roles = ['sa']
    await markForDiscipline(payload)
    const paths = revalidatePath.mock.calls.map((c) => c[0])
    expect(paths).toContain('/dashboard/employees/g-db/deviations')
    expect(paths).toContain('/dashboard/employees/g-db/consecutive-duty')
    expect(paths.some((p: string) => p.includes('g-1'))).toBe(false)
  })

  it('refreshes only the two dashboards when the resolved row has no guard', async () => {
    roles = ['sa']
    rpc.mockResolvedValue({ data: [{ id: 'a-1', guard_id: null }], error: null })
    expect(await markForDiscipline(payload)).toEqual({ ok: true })
    expect(revalidatePath).toHaveBeenCalledTimes(2)
  })
})

describe('error mapping — by code, never the raw message', () => {
  const cases: Array<[string | undefined, string]> = [
    ['42501', 'You can only record this for your own sites.'],
    ['P0002', 'This deviation is no longer available. Refresh and try again.'],
    ['22023', 'Could not save. Try again.'],
    ['23505', 'Could not save. Try again.'],
    [undefined, 'Could not save. Try again.'],
  ]
  it.each(cases)('code %s', async (code, message) => {
    roles = ['admin']
    for (const call of [
      () => recordDeviationReason(payload, 'x'),
      () => markForDiscipline(payload),
      () => approveDeviation(payload, 'x'),
    ]) {
      rpc.mockResolvedValue({ data: null, error: { code, message: 'secret detail: violates policy on deviation_actions' } })
      expect(await call()).toEqual({ error: message })
    }
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('logs constant text with allowlisted ids only (no raw message)', async () => {
    roles = ['sa']
    rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'secret detail' } })
    await markForDiscipline(payload)
    const logged = consoleError.mock.calls[0]
    expect(logged[0]).toBe('[deviation-actions] record failed')
    expect(JSON.stringify(logged)).not.toContain('secret detail')
    expect(logged[1]).toMatchObject({ code: '42501', action: 'for_discipline', detachmentId: 'd-1', userId: 'user-1' })
  })

  it('an empty RPC answer is an error, not a silent success', async () => {
    roles = ['sa']
    rpc.mockResolvedValue({ data: [], error: null })
    expect(await markForDiscipline(payload)).toEqual({ error: 'Could not save. Try again.' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('no direct deviation_actions insert anywhere', () => {
  // The session INSERT grant is revoked: record_deviation_action is the only writer from the app (the discipline-cases page
  // only UPDATEs ias_record_id via the service role).
  const ROOTS = ['app', 'lib', 'components']
  function walk(dir: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '__tests__') continue
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, out)
      else if (/\.(ts|tsx|mjs)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p)
    }
    return out
  }
  it('finds no .from(\'deviation_actions\').insert( in app code', () => {
    const offenders = ROOTS.flatMap((r) => walk(join(process.cwd(), r))).filter((f) =>
      /from\(\s*['"]deviation_actions['"]\s*\)\s*\.insert\s*\(/.test(readFileSync(f, 'utf8').replace(/\s+/g, ' ')),
    )
    expect(offenders).toEqual([])
  })
})
