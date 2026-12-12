import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WEEKDAYS } from './types'

const mocks = vi.hoisted(() => ({
  admin: vi.fn(), client: vi.fn(), notifyAdmins: vi.fn(), notifySupervisors: vi.fn(),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.admin }))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.client }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: mocks.notifyAdmins }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: mocks.notifySupervisors }))
import { emitProposalFiled, emitProposalReviewed } from './read'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>

let tables: Record<string, Row[]>

// Minimal query double: the emitters only ever do
// `.select(...).eq(...)[.maybeSingle()]`, so predicates + single are enough.
// Everything downstream of the read — mapProposalRow, mapLivePostRow,
// summarizeDiff, describeDiff — stays real, which is what makes the body
// assertions below meaningful.
function database() {
  return {
    from(table: string) {
      let single = false
      const predicates: ((row: Row) => boolean)[] = []
      const query = {
        select: () => query,
        eq: (key: string, value: unknown) => { predicates.push(row => row[key] === value); return query },
        maybeSingle: () => { single = true; return query },
        then(resolve: (value: unknown) => unknown) {
          let rows = (tables[table] ?? []).filter(row => predicates.every(test => test(row)))
          if (table === 'detachment_post_proposals') {
            rows = rows.map(row => ({
              ...row,
              items: (tables.detachment_post_proposal_items ?? []).filter(i => i.proposal_id === row.id),
            }))
          }
          return Promise.resolve(resolve({ data: single ? rows[0] ?? null : rows, error: null }))
        },
      }
      return query
    },
  }
}

function livePost(id: string, overrides: Row = {}): Row {
  return {
    id, detachment_id: 'det-1', post_code: id, post_name: `Name ${id}`, display_order: 0,
    shift_filter: 'DS', command_role: null, days_active: WEEKDAYS, post_type: 'permanent',
    is_active: true, updated_at: 'post-time', area_id: 'area-1', area: { name: 'Entrance' },
    ds_start: '07:00', ds_end: '19:00', ns_start: null, ns_end: null, ...overrides,
  }
}

function item(overrides: Row = {}): Row {
  return {
    proposal_id: 'prop-1', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
    post_code: 'P-NEW', post_name: 'New post', shift_filter: 'DS', command_role: null,
    days_active: WEEKDAYS, post_type: 'permanent', area_id: 'area-1', area_name: null,
    ds_start: '07:00', ds_end: '19:00', ns_start: null, ns_end: null, note: null, ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  tables = {
    detachment_post_proposals: [{
      id: 'prop-1', detachment_id: 'det-1', template_name: null, status: 'submitted',
      proposed_by: 'user-sample', submitted_at: 'sub-time', reviewed_by: null, reviewed_at: null,
      reject_reason: null, idof_entry_id: null, applied_at: null, enable_dar: true,
      created_at: 'create-time', updated_at: 'update-time',
      detachment: { name: 'Inoza Tower' },
    }],
    detachment_post_proposal_items: [],
    detachment_posts: [livePost('post-1')],
  }
  mocks.admin.mockReturnValue(database())
  mocks.client.mockResolvedValue(database())
  mocks.notifyAdmins.mockResolvedValue(undefined)
  mocks.notifySupervisors.mockResolvedValue(undefined)
})

describe('emitProposalFiled', () => {
  it('describes the real diff against the live posts and names the detachment', async () => {
    tables.detachment_post_proposal_items = [
      item({ post_code: 'P-9' }),
      item({ post_code: 'P-10', sort_order: 1 }),
      item({ op: 'deactivate', post_id: 'post-1', sort_order: 2 }),
    ]

    await emitProposalFiled('prop-1')

    expect(mocks.notifyAdmins).toHaveBeenCalledTimes(1)
    const [input, ctx] = mocks.notifyAdmins.mock.calls[0]
    expect(input.type).toBe('post_proposal_filed')
    expect(input.title).toBe('Post table proposal · Inoza Tower')
    // Computed by the real summarizeDiff/describeDiff, not a hardcoded string.
    expect(input.body).toBe('+2 posts · 1 deactivated')
    expect(input.detachmentId).toBe('det-1')
    expect(input.resourceId).toBe('prop-1')
    expect(input.payload).toMatchObject({ creates: 2, deactivations: 1, item_count: 3 })
    // The audience context is what scopes the email leg to the site's admins.
    expect(ctx).toEqual({ detachmentId: 'det-1' })
  })

  it('carries the deep-link payload the href resolver needs', async () => {
    tables.detachment_post_proposal_items = [item()]
    await emitProposalFiled('prop-1')
    expect(mocks.notifyAdmins.mock.calls[0][0].payload.detachment_id).toBe('det-1')
  })

  it('stays silent for a template row, which is never submitted', async () => {
    tables.detachment_post_proposals[0].detachment_id = null
    tables.detachment_post_proposals[0].template_name = 'Mall standard'
    await emitProposalFiled('prop-1')
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })

  it('stays silent when the proposal cannot be read', async () => {
    await emitProposalFiled('does-not-exist')
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })

  it('swallows a fan-out failure so the submit still reports success', async () => {
    tables.detachment_post_proposal_items = [item()]
    mocks.notifyAdmins.mockRejectedValue(new Error('smtp down'))
    await expect(emitProposalFiled('prop-1')).resolves.toBeUndefined()
  })
})

describe('emitProposalReviewed', () => {
  it('targets the filer, without whom the registry audience resolves to nobody', async () => {
    await emitProposalReviewed('prop-1', true)

    expect(mocks.notifySupervisors).toHaveBeenCalledTimes(1)
    const [input] = mocks.notifySupervisors.mock.calls[0]
    expect(input.type).toBe('post_proposal_reviewed')
    expect(input.filerUserId).toBe('user-sample')
    expect(input.detachmentId).toBe('det-1')
    expect(input.title).toBe('Post table approved · Inoza Tower')
    expect(input.body).toBe('It is now the live DAR roster.')
    expect(input.payload).toMatchObject({ approved: true, proposal_id: 'prop-1' })
  })

  it('passes the rejection reason through to the body', async () => {
    tables.detachment_post_proposals[0].reject_reason = '  Post 9 needs an IDOF first.  '
    await emitProposalReviewed('prop-1', false)
    const [input] = mocks.notifySupervisors.mock.calls[0]
    expect(input.title).toBe('Post table rejected · Inoza Tower')
    expect(input.body).toBe('Reason: Post 9 needs an IDOF first.')
    expect(input.payload.approved).toBe(false)
  })

  it('never prints a null reason when one was somehow not recorded', async () => {
    tables.detachment_post_proposals[0].reject_reason = '   '
    await emitProposalReviewed('prop-1', false)
    const body = mocks.notifySupervisors.mock.calls[0][0].body
    expect(body).not.toMatch(/null|undefined/)
    expect(body).toBe('No reason was recorded. Ask the reviewing admin before re-filing.')
  })

  it('swallows a fan-out failure so the approve still reports success', async () => {
    mocks.notifySupervisors.mockRejectedValue(new Error('insert failed'))
    await expect(emitProposalReviewed('prop-1', true)).resolves.toBeUndefined()
  })
})
