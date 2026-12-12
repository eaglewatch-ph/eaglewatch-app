import { beforeEach, describe, expect, it, vi } from 'vitest'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

// Every backfill write's callers repaint (BackfillWorklistClient run() after every
// settled attempt, EpisodeEditDialog, ImportPanel once after its batch loop), so no
// action may revalidatePath — each one is an extra full render (per 500-row batch
// for the importer).

const FILE = 'app/dashboard/admin/human-resources/experience/backfill/actions.ts'
const ACTIONS = ['datePriorStint', 'undoDatePriorStint', 'dateUndatedExitStart', 'undoDateUndatedExitStart',
  'skipPriorStint', 'unskipPriorStint', 'bulkDatePriorEmployments', 'previewPriorEmploymentImport']

describe('backfill actions — structural', () => {
  const m = analyzeFile(FILE)
  it('exports exactly the known actions', () => expect([...m.actions].sort()).toEqual([...ACTIONS].sort()))
  for (const a of ACTIONS) it(`${a} never reaches revalidatePath`, () => expect(m.reaches(a, 'revalidatePath')).toBe(false))
})

// ── Behavioural: drive the real write paths, assert success FIRST, then the spy ──

const EP = '11111111-1111-4111-8111-111111111111'

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  // Scripted per-test state read by the fake Supabase client below.
  db: {
    episode: null as Record<string, unknown> | null,
    ledger: null as Record<string, unknown> | null,
    updateRows: [] as Array<{ id: string }>,
    ledgerDeleteError: null as { message: string } | null,
  },
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'admin-1' } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))
vi.mock('@/lib/datetime/pht', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/datetime/pht')>()),
  todayPHT: () => '2026-10-02',
}))

const worklistRow = {
  kind: 'prior_stint', episodeId: EP, employeeId: 'emp-1', name: 'Old Guard', currentCode: 'G-NEW',
  priorCode: 'G-OLD', currentStintStart: '2024-01-01', detachment: null, status: 'active', tab: 'pending',
  start: null, end: null, years: null, skipNote: null, skippedAt: null,
  exitDate: null, exitReason: null, exitDateIsPlaceholder: false,
}
vi.mock('../data', () => ({
  loadBackfillWorklist: vi.fn(async () => ({ rows: [worklistRow] })),
}))

// Chainable, thenable query builder. The terminal result depends on the table and
// the last write verb used (update / delete / upsert), scripted via mocks.db.
function makeClient() {
  const { db } = mocks
  return {
    from(table: string) {
      let verb: 'select' | 'update' | 'delete' | 'upsert' = 'select'
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit']) q[m] = () => q
      for (const v of ['update', 'delete', 'upsert'] as const) q[v] = () => { verb = v; return q }
      q.maybeSingle = async () => {
        if (table === 'employee_employment_episodes') return { data: db.episode, error: null }
        if (table === 'exit_start_backfills') return { data: db.ledger, error: null }
        if (table === 'employees') return { data: { start_date: '2024-01-01' }, error: null }
        return { data: null, error: null }
      }
      q.then = (resolve: (v: unknown) => unknown) => {
        if (table === 'employee_employment_episodes' && verb === 'update') return resolve({ data: db.updateRows, error: null })
        if (table === 'exit_start_backfills' && verb === 'delete') return resolve({ data: [], error: db.ledgerDeleteError })
        return resolve({ data: [], error: null })
      }
      return q
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient(), hasAdminClient: () => true }))

import {
  datePriorStint, bulkDatePriorEmployments, undoDateUndatedExitStart,
} from '../actions'

const undatedMarker = {
  id: EP, employee_id: 'emp-1', source: 'legacy_array', start_date: null, end_date: null,
  exit_reason: 'unknown_legacy', notes: null,
}

beforeEach(() => {
  mocks.revalidatePath.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  mocks.db.episode = { ...undatedMarker }
  mocks.db.ledger = null
  mocks.db.updateRows = [{ id: EP }]
  mocks.db.ledgerDeleteError = null
})

describe('backfill actions — behavioural (no revalidatePath on a real write path)', () => {
  it('datePriorStint succeeds and does not revalidate', async () => {
    const res = await datePriorStint(EP, { start: '2018-06-27', end: '2023-12-28' })
    expect(res).toEqual({ ok: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('bulkDatePriorEmployments writes the row and does not revalidate', async () => {
    const res = await bulkDatePriorEmployments([
      { line: 1, code: 'G-OLD', start: '2018-06-27', end: '2023-12-28', exitReason: null, note: null },
    ])
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('unreachable')
    expect(res.results[0].ok).toBe(true)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('undoDateUndatedExitStart returns an error after clearing the date when the ledger delete fails — and still does not revalidate (the client repaints on returned errors)', async () => {
    mocks.db.episode = { ...undatedMarker, source: 'xls_import', start_date: '2020-01-01', end_date: '2022-01-01', exit_reason: 'resigned' }
    mocks.db.ledger = { episode_id: EP, start_date: '2020-01-01' }
    mocks.db.ledgerDeleteError = { message: 'boom' }
    const res = await undoDateUndatedExitStart(EP)
    expect(res.ok).toBe(false)
    expect(res).toMatchObject({ error: expect.stringContaining('Start date cleared') })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})
