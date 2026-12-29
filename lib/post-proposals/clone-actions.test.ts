import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupervisorPortalAccess } from '@/lib/auth'
import { WEEKDAYS } from './types'

const mocks = vi.hoisted(() => ({ auth: vi.fn(), coverage: vi.fn(), gate: vi.fn(), client: vi.fn(), admin: vi.fn(), audit: vi.fn(), rpc: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: mocks.auth }))
vi.mock('@/lib/dar-scope', () => ({ hasSupervisorCoverage: mocks.coverage }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: mocks.gate, rateLimitError: () => ({ message: 'Too many saves.' }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.admin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: mocks.audit, AUDIT_ACTIONS: { post_proposal: { draft_saved: 'draft_saved' } } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
import { applyTemplate, cloneIntoDraft, previewProposalClone, reopenFromRejected, saveAsTemplate, saveProposalDraft, submitProposal, withdrawProposal } from './actions'
import { listClonableDetachments, listTemplates } from './read'

// A small query double keeps the real readers, mappers, projection, clone and
// action code in the test. It models predicates/CAS, and records every write.
type Row = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
let tables: Record<string, Row[]>
let writes: { table: string; op: string; rows: Row[]; admin: boolean }[]
let failItems: boolean
let lostRpc: boolean
let failReads: boolean
let loseClaim: boolean
let access: SupervisorPortalAccess
function database(admin = false) {
  return { rpc: mocks.rpc, from(table: string) {
    let op = 'read', values: Row[] = [], single = false, start = 0, end = Infinity
    const predicates: ((row: Row) => boolean)[] = []
    const query = {
      select: () => query,
      eq: (key: string, value: unknown) => { predicates.push(row => key === 'detachment_posts.is_active' ? tables.detachment_posts.some(post => post.detachment_id === row.id && post.is_active) : row[key] === value); return query },
      is: (key: string, value: unknown) => { predicates.push(row => (row[key] ?? null) === value); return query },
      not: (key: string, _operator: string, value: unknown) => { predicates.push(row => (row[key] ?? null) !== value); return query },
      in: (key: string, values: unknown[]) => { predicates.push(row => values.includes(row[key])); return query },
      order: () => query,
      limit: () => query,
      range: (from: number, to: number) => { start = from; end = to; return query },
      maybeSingle: () => { single = true; return query },
      single: () => { single = true; return query },
      insert: (input: Row | Row[]) => { op = 'insert'; values = Array.isArray(input) ? input : [input]; return query },
      update: (input: Row) => { op = 'update'; values = [input]; return query },
      delete: () => { op = 'delete'; return query },
      then(resolve: (value: unknown) => unknown) {
        if (failReads && op === 'read') return Promise.resolve(resolve({ data: null, error: { message: 'database unavailable' } }))
        let result = (tables[table] ?? []).filter(row => predicates.every(test => test(row)))
        let error = null
        if (op === 'insert') {
          writes.push({ table, op, rows: values, admin })
          if (table === 'detachment_post_proposal_items' && failItems) error = { code: 'failure' }
          else if (table === 'detachment_post_proposals' && values.some(value => value.template_name && tables[table].some(row => row.detachment_id === value.detachment_id && row.template_name?.toLowerCase() === value.template_name.toLowerCase()))) error = { code: '23505' }
          else { result = values.map((value, i) => ({ id: `created-${tables[table].length + i}`, updated_at: 'created-time', ...value })); tables[table].push(...result) }
        } else if (op === 'update') {
          writes.push({ table, op, rows: result, admin })
          if (loseClaim) result = []
          else result.forEach(row => Object.assign(row, values[0], { updated_at: 'claimed-time' }))
        } else if (op === 'delete') {
          writes.push({ table, op, rows: result, admin })
          tables[table] = tables[table].filter(row => !result.includes(row))
        }
        result = result.slice(start, end + 1).map(row => table === 'detachment_post_proposals' ? { ...row, items: tables.detachment_post_proposal_items.filter(item => item.proposal_id === row.id) } : row)
        return Promise.resolve(resolve({ data: error ? null : single ? result[0] ?? null : result, error }))
      },
    }
    return query
  } }
}
function post(id: string, detachment_id: string, overrides: Row = {}): Row {
  return { id, detachment_id, post_code: id, post_name: `Name ${id}`, display_order: 0, shift_filter: 'DS', command_role: null, days_active: WEEKDAYS, post_type: 'permanent', is_active: true, updated_at: 'post-time', area_id: 'area-source', area: { name: 'Entrance' }, ds_start: '07:00', ds_end: '19:00', ns_start: null, ns_end: null, ...overrides }
}
function item(overrides: Row = {}): Row {
  return { id: 'item', proposal_id: 'draft', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0, post_code: 'P', post_name: 'Proposed', shift_filter: 'DS', command_role: null, days_active: WEEKDAYS, post_type: 'permanent', area_id: null, area_name: 'Gate', ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null, ...overrides }
}
function draft() { tables.detachment_post_proposals.push({ id: 'draft', detachment_id: 'target', status: 'draft', updated_at: 'v1', template_name: null }) }
const version = { proposalId: 'draft', expectedUpdatedAt: 'v1' }
const emptyVersion = { proposalId: null, expectedUpdatedAt: null }
beforeEach(() => {
  vi.clearAllMocks()
  access = { userId: 'actor', isAdmin: false, isSupervisor: true, detachmentIds: ['target', 'source'], roles: [], employeeId: null, detachments: [], supervisors: [], clients: [] }
  mocks.auth.mockImplementation(async () => access)
  mocks.coverage.mockResolvedValue(true); mocks.gate.mockResolvedValue({ allowed: true }); mocks.audit.mockResolvedValue(undefined)
  tables = { detachments: [{ id: 'target', name: 'Target' }, { id: 'source', name: 'Source' }, { id: 'outside', name: 'Outside' }, { id: 'empty', name: 'Empty' }], detachment_posts: [post('SRC', 'source'), post('OUT', 'outside')], detachment_post_proposals: [], detachment_post_proposal_items: [] }
  writes = []; failItems = false; lostRpc = false; failReads = false; loseClaim = false
  // Only models the RPC contract for action behavior. Real transaction/role/
  // rollback/concurrency guarantees are proved against local PostgreSQL.
  mocks.rpc.mockImplementation((_name: string, args: Row) => ({ single: async () => {
    let parent = tables.detachment_post_proposals.find(row => row.id === args.p_proposal_id)
    if (loseClaim || (args.p_proposal_id && (!parent || parent.updated_at !== args.p_expected_updated_at || !args.p_expected_updated_at))
      || (!args.p_proposal_id && tables.detachment_post_proposals.some(row => row.detachment_id === args.p_detachment_id && !row.template_name && ['draft', 'submitted'].includes(row.status)))) {
      return { data: null, error: { code: 'EWT01' } }
    }
    if (lostRpc) return { data: null, error: { message: 'fetch failed' } }
    if (failItems) return { data: null, error: { code: '23514' } }
    if (!parent) {
      parent = { id: 'created-draft', detachment_id: args.p_detachment_id, status: 'draft', template_name: null }
      tables.detachment_post_proposals.push(parent)
    }
    parent.updated_at = 'claimed-time'
    const id = parent.id
    tables.detachment_post_proposal_items = [
      ...tables.detachment_post_proposal_items.filter(row => row.proposal_id !== id),
      ...args.p_items.map((item: Row, index: number) => ({ ...item, id: 'rpc-item-' + index, proposal_id: id })),
    ]
    return { data: { proposal_id: id, updated_at: parent.updated_at }, error: null }
  } }))
  mocks.client.mockImplementation(async () => database()); mocks.admin.mockImplementation(() => database(true))
})

describe.each([false, true])('clone/template actions admin=%s', isAdmin => {
  beforeEach(() => { access.isAdmin = isAdmin })
  it('lists only sites with active posts, intersecting supervisor access', async () => {
    expect((await listClonableDetachments(access)).map(row => row.id)).toEqual(isAdmin ? ['source', 'outside'] : ['source'])
  })
  it('denies target coverage without writes', async () => {
    mocks.coverage.mockResolvedValue(false)
    expect((await cloneIntoDraft('target', 'source', emptyVersion)).ok).toBe(false)
    expect((await applyTemplate('target', 'template', emptyVersion)).ok).toBe(false)
    expect(writes).toEqual([])
  })
  it('appends copies without overwriting pending edits and strips source ids', async () => {
    draft(); tables.detachment_post_proposal_items.push(item())
    tables.detachment_posts.push(post('SRC', 'target', { id: 'inactive', post_code: 'SRC', is_active: false }), post('DC', 'target', { command_role: 'dc' }))
    tables.detachment_posts[0].command_role = 'dc'
    const preview = await previewProposalClone('target', { kind: 'detachment', id: 'source' }, version)
    expect(preview.ok && preview.data.changes).toEqual(['SRC → SRC-2 (code already in use)', 'SRC-2: duplicate command role removed'])
    const result = await cloneIntoDraft('target', 'source', version)
    expect(result.ok).toBe(true)
    const saved = tables.detachment_post_proposal_items
    expect(saved).toHaveLength(2)
    expect(saved[0].post_name).toBe('Proposed')
    expect(saved[1]).toMatchObject({ op: 'create', post_id: null, expected_updated_at: null, post_code: 'SRC-2', post_name: 'Name SRC', command_role: null, area_id: null, area_name: 'Entrance', ds_start: '07:00' })
    expect(saved[1].id).not.toBe('SRC')
  })
  it('rejects stale versions and a draft that appeared since an empty editor loaded', async () => {
    draft(); tables.detachment_post_proposal_items.push(item())
    expect((await cloneIntoDraft('target', 'source', { ...version, expectedUpdatedAt: 'old' })).ok).toBe(false)
    expect((await cloneIntoDraft('target', 'source', emptyVersion)).ok).toBe(false)
    expect(writes).toHaveLength(0)
  })
  it('does not touch items when another writer wins the final CAS', async () => {
    draft(); tables.detachment_post_proposal_items.push(item()); loseClaim = true
    expect((await cloneIntoDraft('target', 'source', version)).ok).toBe(false)
    expect(tables.detachment_post_proposal_items).toHaveLength(1)
    expect(writes.filter(write => write.table.endsWith('_items'))).toEqual([])
  })
  it('saves only proposal items, hydrates nullable updates, excludes deactivations and scopes the template', async () => {
    draft()
    tables.detachment_posts.push(post('UPD', 'target'), post('DEL', 'target'), post('UNCHANGED', 'target'))
    tables.detachment_post_proposal_items.push(item({ op: 'update', post_id: 'UPD', expected_updated_at: 'post-time', post_code: null, post_name: null, shift_filter: null, days_active: null, post_type: null, area_name: null }), item({ id: 'deleted', op: 'deactivate', post_id: 'DEL' }))
    const result = await saveAsTemplate('draft', ' My template ', 'v1')
    expect(result.ok).toBe(true)
    const template = tables.detachment_post_proposals.find(row => row.template_name)
    expect(template).toMatchObject({ detachment_id: isAdmin ? null : 'target', template_name: 'My template', status: 'draft' })
    const saved = tables.detachment_post_proposal_items.filter(row => row.proposal_id === template?.id)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ op: 'create', post_id: null, expected_updated_at: null, post_code: 'UPD', post_name: 'Name UPD', days_active: WEEKDAYS, area_name: null, area_id: null, ds_start: null })
    expect(mocks.audit).toHaveBeenCalled()
  })
  it('reports duplicate template names case-insensitively within scope', async () => {
    draft(); tables.detachment_post_proposal_items.push(item())
    expect((await saveAsTemplate('draft', 'Name', 'v1')).ok).toBe(true)
    expect(await saveAsTemplate('draft', 'name', 'v1')).toMatchObject({ ok: false, error: expect.stringContaining('already exists') })
  })
  it('cleans up only the new owned template after item insert failure, allowing retry', async () => {
    draft(); tables.detachment_post_proposal_items.push(item()); failItems = true
    expect((await saveAsTemplate('draft', 'Name', 'v1')).ok).toBe(false)
    expect(tables.detachment_post_proposals).toHaveLength(1)
    expect(writes.find(write => write.op === 'delete')).toMatchObject({ admin: true, rows: [expect.objectContaining({ template_name: 'Name', proposed_by: 'actor' })] })
    failItems = false
    expect((await saveAsTemplate('draft', 'Name', 'v1')).ok).toBe(true)
  })
  it('applies org templates as create items and keeps pending draft edits', async () => {
    draft(); tables.detachment_post_proposal_items.push(item())
    tables.detachment_post_proposals.push({ id: 'template', detachment_id: null, template_name: 'Org', status: 'draft' })
    tables.detachment_post_proposal_items.push(item({ id: 'template-item', proposal_id: 'template' }))
    const result = await applyTemplate('target', 'template', version)
    expect(result.ok && result.data.items.map(row => row.post_code)).toEqual(['P', 'P-2'])
  })
  it('rejects template creation with stale proposal/live-post versions or denied coverage', async () => {
    draft(); tables.detachment_post_proposal_items.push(item())
    expect((await saveAsTemplate('draft', 'Name', 'stale')).ok).toBe(false)
    mocks.coverage.mockResolvedValue(false)
    expect((await saveAsTemplate('draft', 'Name', 'v1')).ok).toBe(false)
    expect(writes).toHaveLength(0)
  })
})

it('denies out-of-scope sources for supervisors but allows admins', async () => {
  expect((await cloneIntoDraft('target', 'outside', emptyVersion)).ok).toBe(false)
  expect(writes).toHaveLength(0)
  access.isAdmin = true
  expect((await cloneIntoDraft('target', 'outside', emptyVersion)).ok).toBe(true)
})
it('denies inaccessible site templates', async () => {
  tables.detachment_post_proposals.push({ id: 'template', detachment_id: 'outside', template_name: 'Private', status: 'draft' })
  tables.detachment_post_proposal_items.push(item({ proposal_id: 'template' }))
  expect((await applyTemplate('target', 'template', emptyVersion)).ok).toBe(false)
  expect(writes).toHaveLength(0)
})
it('fails closed when the RLS source is absent', async () => {
  expect((await cloneIntoDraft('target', 'missing', emptyVersion)).ok).toBe(false)
  expect((await applyTemplate('target', 'missing', emptyVersion)).ok).toBe(false)
  expect(writes).toHaveLength(0)
})
it('surfaces read errors instead of empty option lists', async () => {
  failReads = true
  await expect(listClonableDetachments(access)).rejects.toBeTruthy()
  await expect(listTemplates()).rejects.toBeTruthy()
})
it('requires the caller version even for direct draft saves', async () => {
  draft()
  expect((await saveProposalDraft({ detachmentId: 'target', proposalId: 'draft', expectedUpdatedAt: null, items: [] })).ok).toBe(false)
  expect((await saveProposalDraft({ detachmentId: 'target', ...emptyVersion, items: [] })).ok).toBe(false)
  expect(writes).toHaveLength(0)
})
it('rate limits every new write entry point', async () => {
  mocks.gate.mockResolvedValue({ allowed: false })
  expect((await cloneIntoDraft('target', 'source', emptyVersion)).ok).toBe(false)
  expect((await applyTemplate('target', 'template', emptyVersion)).ok).toBe(false)
  expect((await saveAsTemplate('draft', 'name', 'v1')).ok).toBe(false)
  expect(writes).toHaveLength(0)
})

it.each(['create', 'update'])('resolves the selected area name for %s items before stripping foreign ids', async op => {
  draft()
  tables.inspection_quadrants = [{ id: 'area-b', name: 'Loading bay' }]
  tables.detachment_posts.push(post('UPD', 'target'))
  tables.detachment_post_proposal_items.push(item({ op, post_id: op === 'update' ? 'UPD' : null, expected_updated_at: op === 'update' ? 'post-time' : null, area_id: 'area-b', area_name: null }))
  const result = await saveAsTemplate('draft', 'Area copy', 'v1')
  expect(result.ok).toBe(true)
  expect(tables.detachment_post_proposal_items.find(row => row.proposal_id !== 'draft')).toMatchObject({ area_id: null, area_name: 'Loading bay' })
})
it('rejects a template when the source update timestamp is stale', async () => {
  draft(); tables.detachment_posts.push(post('UPD', 'target'))
  tables.detachment_post_proposal_items.push(item({ op: 'update', post_id: 'UPD', expected_updated_at: 'stale' }))
  expect(await saveAsTemplate('draft', 'Stale', 'v1')).toMatchObject({ ok: false, error: expect.stringContaining('source post changed') })
  expect(writes).toHaveLength(0)
})
it('lists only draft templates with their scope', async () => {
  tables.detachment_post_proposals.push({ id: 'org', detachment_id: null, template_name: 'Org', status: 'draft' }, { id: 'site', detachment_id: 'source', template_name: 'Site', status: 'draft' }, { id: 'normal', detachment_id: 'source', template_name: null, status: 'draft' })
  expect(await listTemplates()).toEqual([{ id: 'org', name: 'Org', detachmentId: null }, { id: 'site', name: 'Site', detachmentId: 'source' }])
})

it.each([null, 'New loading area'])('preserves an explicit update area value %s when saving and applying a legacy template', async areaName => {
  draft()
  tables.detachment_posts.push(post('UPD', 'target'))
  tables.detachment_post_proposal_items.push(item({ op: 'update', post_id: 'UPD', expected_updated_at: 'post-time', area_id: null, area_name: areaName }))
  const saved = await saveAsTemplate('draft', 'Area intent', 'v1')
  expect(saved.ok).toBe(true)
  expect(tables.detachment_post_proposal_items.find(row => row.proposal_id !== 'draft')).toMatchObject({ area_id: null, area_name: areaName })
  tables.detachment_post_proposals.push({ id: 'legacy-template', detachment_id: 'target', template_name: 'Legacy', status: 'draft' })
  tables.detachment_post_proposal_items.push(item({ proposal_id: 'legacy-template', op: 'update', post_id: 'UPD', expected_updated_at: 'post-time', area_id: null, area_name: areaName }))
  const preview = await previewProposalClone('target', { kind: 'template', id: 'legacy-template' }, version)
  expect(preview.ok && preview.data.added[0]).toMatchObject({ area_id: null, area_name: areaName })
})

it.each(['clone', 'template'])('surfaces atomic RPC insert failure for %s without client-side delete or replacing pending items', async kind => {
  draft(); tables.detachment_post_proposal_items.push(item())
  if (kind === 'template') {
    tables.detachment_post_proposals.push({ id: 'template', detachment_id: null, template_name: 'Org', status: 'draft' })
    tables.detachment_post_proposal_items.push(item({ proposal_id: 'template', id: 'template-item' }))
  }
  const before = structuredClone(tables)
  failItems = true
  const result = kind === 'clone' ? await cloneIntoDraft('target', 'source', version) : await applyTemplate('target', 'template', version)
  expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Could not confirm the save') })
  expect(tables).toEqual(before)
  expect(writes).toEqual([])
  expect(mocks.rpc).toHaveBeenCalledWith('save_post_proposal_draft', expect.objectContaining({ p_proposal_id: 'draft', p_expected_updated_at: 'v1' }))
})
it('sends only allowed item fields to the atomic RPC', async () => {
  draft()
  await saveProposalDraft({ detachmentId: 'target', ...version, items: [item({ clientKey: 'client-key', proposed_by: 'forged', proposal_id: 'foreign' }) as never] })
  const args = mocks.rpc.mock.calls[0][1]
  expect(args.p_items[0]).not.toHaveProperty('id')
  expect(args.p_items[0]).not.toHaveProperty('clientKey')
  expect(args.p_items[0]).not.toHaveProperty('proposal_id')
  expect(args.p_items[0]).not.toHaveProperty('proposed_by')
  expect(writes).toEqual([])
})
// Catches: the editor dropping a save the action could not confirm (the write may have committed) as if it were a definite conflict.
it('saveProposalDraft marks an unconfirmed database answer, not a version conflict', async () => {
  draft()
  lostRpc = true
  expect(await saveProposalDraft({ detachmentId: 'target', ...version, items: [item() as never] })).toMatchObject({ ok: false, unconfirmed: true })
  lostRpc = false
  const conflict = await saveProposalDraft({ detachmentId: 'target', proposalId: 'draft', expectedUpdatedAt: 'stale', items: [item() as never] })
  expect(conflict).toMatchObject({ ok: false, error: expect.stringContaining('changed since you loaded it') })
  expect(conflict).not.toHaveProperty('unconfirmed')
})
// Catches (R3-B3): a database error that carries a SQLSTATE (a check violation, a permission denial) was marked unconfirmed, so the editor kept it as a maybe-committed
// attempt and would adopt a later draft of equal content although this save rolled back.
it('saveProposalDraft does not mark an error the database answered with a SQLSTATE as unconfirmed', async () => {
  draft()
  failItems = true
  const res = await saveProposalDraft({ detachmentId: 'target', ...version, items: [item() as never] })
  expect(res).toMatchObject({ ok: false })
  expect(res).not.toHaveProperty('unconfirmed')
})
// Catches (R6-B2): an admin submit that validated a source draft, then waited behind the merge's row lock, turning the proposal the merge just closed (rejected, moved to the kept
// site) back to 'submitted' at the kept site, still carrying the merge's reject reason. The update must only fire on the draft it validated, at the site it validated against.
describe('submitProposal', () => {
  it('submits a draft that is still the one it validated', async () => {
    tables.detachment_post_proposals.push({ id: 'draft', detachment_id: 'source', status: 'draft', updated_at: 'v1', template_name: null })
    tables.detachment_post_proposal_items.push(item())
    expect(await submitProposal('draft')).toEqual({ ok: true, data: undefined })
    expect(tables.detachment_post_proposals[0].status).toBe('submitted')
  })
  // Catches: an empty request reaching the review queue.
  it('refuses a draft with no items and leaves it a draft', async () => {
    tables.detachment_post_proposals.push({ id: 'draft', detachment_id: 'source', status: 'draft', updated_at: 'v1', template_name: null })
    expect(await submitProposal('draft')).toEqual({ ok: false, error: 'Nothing to send yet. Add or change at least one post first.' })
    expect(writes).toEqual([])
  })
  it('does not reopen a proposal the merge closed between its read and its update', async () => {
    tables.detachment_post_proposals.push({ id: 'draft', detachment_id: 'source', status: 'draft', updated_at: 'v1', template_name: null })
    tables.detachment_post_proposal_items.push(item())
    // the merge commits after submitProposal's read of the draft: closed, and moved to the kept site
    mocks.coverage.mockImplementation(async () => { Object.assign(tables.detachment_post_proposals[0], { status: 'rejected', detachment_id: 'target' }); return true })
    const res = await submitProposal('draft')
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('changed') })
    expect(tables.detachment_post_proposals[0]).toMatchObject({ status: 'rejected', detachment_id: 'target' })
  })
  // Catches (R7-B1): a draft save (it replaces the items and advances updated_at in one transaction) that commits after submitProposal's validation read, filing the second editor's
  // items as 'submitted' without ever validating them (same id, site and status, so only the version told them apart).
  it('does not file a draft that was saved again between its validation read and its update', async () => {
    tables.detachment_post_proposals.push({ id: 'draft', detachment_id: 'source', status: 'draft', updated_at: 'v1', template_name: null })
    tables.detachment_post_proposal_items.push(item())
    mocks.coverage.mockImplementation(async () => { tables.detachment_post_proposals[0].updated_at = 'v2'; return true })
    const res = await submitProposal('draft')
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('changed') })
    expect(tables.detachment_post_proposals[0]).toMatchObject({ status: 'draft', updated_at: 'v2' })
  })
})
// Catches (R8-B2): a withdraw that read a submitted proposal, then waited while an admin rejected it and the merge moved it to the kept site, writing it back to draft by id alone: an open draft
// reappears at the kept site and the closed proposal is reopened. The update must only fire on the submitted proposal it read, at the site it read it at.
describe('withdrawProposal', () => {
  it('moves a submitted proposal back to draft', async () => {
    tables.detachment_post_proposals.push({ id: 'sub', detachment_id: 'source', status: 'submitted', updated_at: 'v1', template_name: null })
    expect(await withdrawProposal('sub')).toEqual({ ok: true, data: undefined })
    expect(tables.detachment_post_proposals[0].status).toBe('draft')
  })
  it('does not reopen a proposal that was rejected and moved by the merge between its read and its update', async () => {
    tables.detachment_post_proposals.push({ id: 'sub', detachment_id: 'source', status: 'submitted', updated_at: 'v1', template_name: null })
    mocks.coverage.mockImplementation(async () => { Object.assign(tables.detachment_post_proposals[0], { status: 'rejected', detachment_id: 'target' }); return true })
    const res = await withdrawProposal('sub')
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('changed') })
    expect(tables.detachment_post_proposals[0]).toMatchObject({ status: 'rejected', detachment_id: 'target' })
  })
})

// Catches #3058 / #3052: the rejected proposal's stamp and DC role are stale against the site's live posts now.
it('reopens a rejected proposal with items refreshed against the live posts and returns the notes', async () => {
  tables.detachment_post_proposals.push({ id: 'old', detachment_id: 'target', status: 'rejected', template_name: null, reviewed_at: 'r' })
  tables.detachment_posts.push(post('LIVE', 'target', { updated_at: 'now', command_role: 'dc' }))
  tables.detachment_post_proposal_items.push(
    item({ id: 'u', proposal_id: 'old', op: 'update', post_id: 'LIVE', expected_updated_at: 'then', post_code: 'LIVE', command_role: 'dc' }),
    item({ id: 'c', proposal_id: 'old', sort_order: 1, post_code: 'NEW', command_role: 'adc' }),
    item({ id: 'c2', proposal_id: 'old', sort_order: 2, post_code: 'NEW2', command_role: 'dc' }),
  )
  const res = await reopenFromRejected('target')
  expect(res).toEqual({ ok: true, data: { proposalId: 'created-1', changes: ['LIVE: post changed since the rejected proposal — check this change', 'NEW2: duplicate command role removed'] } })
  const copied = tables.detachment_post_proposal_items.filter(row => row.proposal_id === 'created-1')
  expect(copied.map(row => [row.post_code, row.expected_updated_at, row.command_role])).toEqual([['LIVE', 'now', 'dc'], ['NEW', null, 'adc'], ['NEW2', null, null]])
})

// Catches: "Start from it" on an empty rejected request leaving an empty draft behind.
it('refuses to reopen a rejected proposal with no items, without inserting a draft', async () => {
  tables.detachment_post_proposals.push({ id: 'old', detachment_id: 'target', status: 'rejected', template_name: null, reviewed_at: 'r' })
  expect(await reopenFromRejected('target')).toMatchObject({ ok: false, error: expect.stringContaining('no post changes') })
  expect(writes).toEqual([])
})

// Catches: "Start from it" leaving an empty draft behind when every post the rejected request changed is gone from the site.
it('refuses to reopen when none of the rejected posts is still at the site, without inserting a draft', async () => {
  tables.detachment_post_proposals.push({ id: 'old', detachment_id: 'target', status: 'rejected', template_name: null, reviewed_at: 'r' })
  tables.detachment_posts.push(post('OFF', 'target', { is_active: false }))
  tables.detachment_post_proposal_items.push(
    item({ id: 'i1', proposal_id: 'old', op: 'update', post_id: 'OFF' }),
    item({ id: 'i2', proposal_id: 'old', op: 'update', post_id: 'GONE', sort_order: 1 }),
  )
  expect(await reopenFromRejected('target')).toMatchObject({ ok: false, error: expect.stringContaining('no longer at this site') })
  expect(writes).toEqual([])
})
