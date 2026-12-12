import { describe, expect, it, vi } from 'vitest'
import {
  loadDraftProposals,
  loadProposalData,
  loadPickableSas,
  loadProposalRows,
  PROPOSAL_LOAD_ERROR,
  shapeProposalRow,
  shapeProposalSummary,
} from '../load-proposals'
import { overlayProposal } from '../proposals'
import type { ClassifiedStore } from '../types'

const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'
const CLIENT = '33333333-3333-4333-8333-333333333333'

const proposalDb = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  client_id: CLIENT,
  name: `Proposal ${id.slice(0, 1)}`,
  note: null,
  status: 'draft',
  created_at: '2026-11-12T01:00:00Z',
  updated_at: '2026-11-12T02:00:00Z',
  ...over,
})

/** A chainable query builder resolving to a fixed page; records the calls made on it. */
function fakeSupabase(tables: Record<string, { data: unknown[] | null; error?: unknown }>) {
  const calls: Array<{ table: string; ops: Array<[string, unknown[]]> }> = []
  const client = {
    from(table: string) {
      const entry = { table, ops: [] as Array<[string, unknown[]]> }
      calls.push(entry)
      const res = tables[table] ?? { data: [] }
      const q: Record<string, unknown> = {}
      for (const op of ['select', 'eq', 'not', 'order']) {
        q[op] = (...args: unknown[]) => {
          entry.ops.push([op, args])
          return q
        }
      }
      q.range = (...args: unknown[]) => {
        entry.ops.push(['range', args])
        return Promise.resolve({ data: res.data, error: res.error ?? null, status: res.error ? 400 : 200 })
      }
      return q
    },
  }
  return { client, calls }
}

describe('shaping', () => {
  it('shapeProposalSummary camelCases and normalises an unknown status to draft', () => {
    expect(shapeProposalSummary(proposalDb(P1, { note: 'n' }))).toEqual({
      id: P1,
      clientId: CLIENT,
      name: 'Proposal 1',
      note: 'n',
      status: 'draft',
      createdAt: '2026-11-12T01:00:00Z',
      updatedAt: '2026-11-12T02:00:00Z',
    })
    expect(shapeProposalSummary(proposalDb(P1, { status: 'weird' })).status).toBe('draft')
    expect(shapeProposalSummary(proposalDb(P1, { status: 'applied' })).status).toBe('applied')
  })

  it('shapeProposalRow produces what overlayProposal consumes', () => {
    const row = shapeProposalRow({
      detachment_id: 'd1',
      proposed_employee_id: 'sa-2',
      proposed_sa_label: null,
      base_employee_ids: ['sa-1'],
    })
    expect(row).toEqual({ detachmentId: 'd1', proposedEmployeeId: 'sa-2', proposedSaLabel: null, baseEmployeeIds: ['sa-1'] })

    const store = (id: string, sa: string | null): ClassifiedStore => ({
      store: {
        detachmentId: id, name: id, storeCode: null, status: 'operational', lat: 14, lng: 121, area: null, city: null,
        storeRegion: null, saEmployeeIds: sa ? [sa] : [], needsReview: false, needsReviewReason: null,
      },
      assignee: sa ? { kind: 'sa', employeeId: sa } : { kind: 'unassigned' },
    })
    const overlay = overlayProposal([store('d1', 'sa-1')], [row])
    expect(overlay.movedStoreIds).toEqual(['d1'])
    expect(overlay.staleRows).toEqual([])
  })

  it('a null base array (older row) becomes empty', () => {
    expect(
      shapeProposalRow({ detachment_id: 'd', proposed_employee_id: null, proposed_sa_label: 'TBD', base_employee_ids: null }).baseEmployeeIds,
    ).toEqual([])
  })
})

describe('reads', () => {
  it('loadDraftProposals filters to the client drafts, newest first, with a stable tiebreak', async () => {
    const { client, calls } = fakeSupabase({ sa_territory_proposals: { data: [proposalDb(P1), proposalDb(P2)] } })
    const out = await loadDraftProposals(client, CLIENT)
    expect(out.map((p) => p.id)).toEqual([P1, P2])
    const ops = calls[0].ops
    expect(ops).toContainEqual(['eq', ['client_id', CLIENT]])
    expect(ops).toContainEqual(['eq', ['status', 'draft']])
    expect(ops).toContainEqual(['order', ['updated_at', { ascending: false }]])
    expect(ops).toContainEqual(['order', ['id', { ascending: true }]])
  })

  it('loadProposalRows reads one proposal in store order', async () => {
    const { client, calls } = fakeSupabase({
      sa_territory_proposal_rows: {
        data: [{ detachment_id: 'd1', proposed_employee_id: 'e1', proposed_sa_label: null, base_employee_ids: [] }],
      },
    })
    const rows = await loadProposalRows(client, P1)
    expect(rows).toEqual([{ detachmentId: 'd1', proposedEmployeeId: 'e1', proposedSaLabel: null, baseEmployeeIds: [] }])
    expect(calls[0].ops).toContainEqual(['eq', ['proposal_id', P1]])
    expect(calls[0].ops).toContainEqual(['order', ['detachment_id', { ascending: true }]])
  })

  it('a failed read throws the fixed retry message and logs a code only', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = fakeSupabase({
      sa_territory_proposals: { data: null, error: { code: '42P01', message: 'relation "x" does not exist: Maria', details: '', hint: '' } },
    })
    await expect(loadDraftProposals(client, CLIENT)).rejects.toThrow(PROPOSAL_LOAD_ERROR)
    expect(spy).toHaveBeenCalledWith('[sa-territories] proposal read failed', { kind: 'proposals', code: '42P01' })
    expect(JSON.stringify(spy.mock.calls)).not.toContain('Maria')
    spy.mockRestore()
  })
})

describe('loadPickableSas', () => {
  it('reads active SAs only (type sa, not permanently out) and returns id and name only', async () => {
    const { client, calls } = fakeSupabase({
      employees: { data: [{ id: 'e1', full_name: ' Ana Cruz ' }, { id: 'e2', full_name: null }] },
    })
    const out = await loadPickableSas(client)
    expect(out).toEqual([
      { employeeId: 'e1', name: 'Ana Cruz' },
      { employeeId: 'e2', name: 'Unknown SA' },
    ])
    expect(calls[0].ops).toContainEqual(['eq', ['employee_type', 'sa']])
    expect(calls[0].ops).toContainEqual(['not', ['status', 'in', '(dismissed,backout,resigned,awol_permanent,deceased)']])
    expect(calls[0].ops).toContainEqual(['select', ['id, full_name']])
  })

  it('a failed read throws the fixed retry message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = fakeSupabase({ employees: { data: null, error: { code: '42501', message: 'x', details: '', hint: '' } } })
    await expect(loadPickableSas(client)).rejects.toThrow(PROPOSAL_LOAD_ERROR)
    spy.mockRestore()
  })
})

describe('loadProposalData', () => {
  const tables = {
    sa_territory_proposals: { data: [proposalDb(P1), proposalDb(P2)] },
    sa_territory_proposal_rows: {
      data: [{ detachment_id: 'd1', proposed_employee_id: null, proposed_sa_label: 'New SA', base_employee_ids: [] }],
    },
  }

  it('no selection: lists the drafts and reads no rows', async () => {
    const { client, calls } = fakeSupabase(tables)
    const out = await loadProposalData(client, CLIENT, null)
    expect(out.proposals).toHaveLength(2)
    expect(out.selected).toBeNull()
    expect(calls.map((c) => c.table)).toEqual(['sa_territory_proposals'])
  })

  it('a selected draft comes back with its rows', async () => {
    const { client } = fakeSupabase(tables)
    const out = await loadProposalData(client, CLIENT, P2)
    expect(out.selected?.proposal.id).toBe(P2)
    expect(out.selected?.rows).toEqual([
      { detachmentId: 'd1', proposedEmployeeId: null, proposedSaLabel: 'New SA', baseEmployeeIds: [] },
    ])
  })

  it('an id that is not one of the listed drafts (forged, discarded, other client) selects nothing and reads no rows', async () => {
    const { client, calls } = fakeSupabase(tables)
    const out = await loadProposalData(client, CLIENT, '99999999-9999-4999-8999-999999999999')
    expect(out.selected).toBeNull()
    expect(calls.map((c) => c.table)).toEqual(['sa_territory_proposals'])
  })
})
