// app/dashboard/admin/website-leads/actions.test.ts
//
// Covers the follow-up left by PR #887: assignLead used to fire its notify +
// email fan-out on a 0-row UPDATE. A denied or missed UPDATE comes back with
// NO error, so `if (error)` alone let the fan-out run and told an admin they
// owned a lead that was never actually re-assigned.
//
// Mock shape follows the sibling precedent in
// app/dashboard/admin/reports-trash/actions.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// --- Mocks (must be hoisted above imports) ---

const requireAdminSectionEdit = vi.hoisted(() => vi.fn())
const rateGate = vi.hoisted(() => vi.fn())
const resolveDispatch = vi.hoisted(() => vi.fn())
const getNotificationMeta = vi.hoisted(() => vi.fn())
const sendEmail = vi.hoisted(() => vi.fn())
const notifInsert = vi.hoisted(() => vi.fn())

// Rows the UPDATE ... .select('id') resolves to. [] = the 0-row case.
let updatedRows: { id: string }[] = []
// Current assignee the pre-read reports, so the "changed?" branch is entered.
let priorAssignee: string | null = null

vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit,
  requireSectionEdit: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: rateGate }))

// Cookie client: the pre-read, the UPDATE, and the lead-label re-read.
const serverStub = {
  from: (_table: string) => ({
    select: (cols: string) => ({
      eq: () => ({
        maybeSingle: () =>
          cols === 'assigned_to'
            ? { data: { assigned_to: priorAssignee } }
            : { data: { company: 'Acme Corp', full_name: 'Acme Corp' } },
      }),
    }),
    update: () => ({
      // .eq('id', id).select('id') → the row-count guard under test
      eq: () => ({ select: () => ({ data: updatedRows, error: null }) }),
    }),
  }),
}
// bulkScaffoldClients swaps in its own cookie-client shape (set per test, null otherwise).
let serverOverride: unknown = null
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => serverOverride ?? serverStub }))

// Service-role client: the notifications insert + the recipient email lookup.
const adminStub = {
  from: (table: string) =>
    table === 'notifications'
      ? { insert: (rows: unknown) => { notifInsert(rows); return { error: null } } }
      : { select: () => ({ in: () => ({ data: [{ id: 'user-2', email: 'assignee@example.com' }] }) }) },
}
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => adminStub }))

vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', () => ({ after: (fn: () => void) => fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'audit.action' }) }),
}))
// Heavy / irrelevant to assignLead — keep the module graph cheap.
vi.mock('@/lib/website-leads/render-proposal', () => ({ renderProposalPdfBuffer: vi.fn() }))
vi.mock('@/lib/website-leads/applicant-comms', () => ({ notifyApplicantOnStatusChange: vi.fn() }))

import { assignLead, bulkScaffoldClients } from './actions'

describe('assignLead — 0-row UPDATE must not fan out (PR #887 follow-up)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    updatedRows = []
    priorAssignee = null
    requireAdminSectionEdit.mockResolvedValue({ ok: true, access: { userId: 'admin-1' } })
    rateGate.mockResolvedValue({ allowed: true })
    // Registry routes to the assignee, email channel ON — so if the guard were
    // missing, BOTH legs would fire and the assertions below would catch it.
    resolveDispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['user-2'] })
    getNotificationMeta.mockResolvedValue({ channels: ['in_app', 'email'] })
  })

  it('returns an error and sends nothing when the UPDATE affects 0 rows', async () => {
    updatedRows = []

    const res = await assignLead('website_inquiries', 'lead-1', 'user-2')

    expect(res).toEqual({ ok: false, error: 'Lead not found (refresh).' })
    expect(notifInsert).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    // The fan-out must be skipped wholesale, not just its final leg.
    expect(resolveDispatch).not.toHaveBeenCalled()
  })

  it('notifies and emails the new assignee when the UPDATE affects a row', async () => {
    updatedRows = [{ id: 'lead-1' }]

    const res = await assignLead('website_inquiries', 'lead-1', 'user-2')

    expect(res).toEqual({ ok: true })
    expect(notifInsert).toHaveBeenCalledWith([
      expect.objectContaining({ recipient_id: 'user-2', kind: 'website.lead_assigned' }),
    ])
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'assignee@example.com' }),
    )
  })

  it('still skips the fan-out on a successful re-assign to the same user', async () => {
    updatedRows = [{ id: 'lead-1' }]
    priorAssignee = 'user-2'

    const res = await assignLead('website_inquiries', 'lead-1', 'user-2')

    expect(res).toEqual({ ok: true })
    expect(notifInsert).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('unassigning (userId null) succeeds without notifying', async () => {
    updatedRows = [{ id: 'lead-1' }]
    priorAssignee = 'user-2'

    const res = await assignLead('website_inquiries', 'lead-1', null)

    expect(res).toEqual({ ok: true })
    expect(notifInsert).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('does not reach the UPDATE when the section gate denies', async () => {
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Only admins can assign leads' })

    const res = await assignLead('website_inquiries', 'lead-1', 'user-2')

    expect(res).toEqual({ ok: false, error: 'Only admins can assign leads' })
    expect(notifInsert).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('bulkScaffoldClients — links or creates every client through the scaffold RPC (#2798)', () => {
  const cookieInsert = vi.fn()
  const rpc = vi.fn()
  let rpcResults: { data: unknown; error: unknown; status?: number }[] = []
  let company = '  Acme Corp '
  // The clients table as the keyset reads see it (ordered by id, 1,000 per page); onClientsRead runs after each page read.
  let clientRows: { id: string; name: string }[] = []
  // When set, every page read resolves to exactly this (an error, or a no-response { data: null, error: null, status: 0 }).
  let clientsResponse: unknown = null
  let clientsReads = 0
  let onClientsRead: (n: number) => void = () => {}
  const clientsQuery = () => {
    const st: { gt: string | null; limit: number } = { gt: null, limit: 1000 }
    const q: any = {
      order: () => q,
      limit: (n: number) => { st.limit = n; return q },
      gt: (_col: string, v: string) => { st.gt = v; return q },
      then: (resolve: (r: unknown) => void) => {
        if (clientsResponse) return resolve(clientsResponse)
        const page = [...clientRows].sort((a, b) => (a.id < b.id ? -1 : 1)).filter((r) => st.gt === null || r.id > st.gt).slice(0, st.limit)
        clientsReads++
        onClientsRead(clientsReads)
        resolve({ data: page, error: null })
      },
    }
    return q
  }
  const bigClients = () => [
    ...Array.from({ length: 1000 }, (_, i) => ({ id: `c${String(i).padStart(4, '0')}`, name: `Filler ${i}` })),
    { id: 'c9999', name: 'Acme Corp' },
  ]
  let inquiries: { id: string; company: string; status: string; meta: object }[] | null = null
  const TWO_LEADS = [
    { id: 'inq-1', company: 'Acme Corp', status: 'won', meta: {} },
    { id: 'inq-2', company: 'Globex Inc', status: 'won', meta: {} },
  ]
  afterEach(() => { serverOverride = null })
  beforeEach(() => {
    vi.clearAllMocks()
    requireAdminSectionEdit.mockResolvedValue({ ok: true, access: { userId: 'admin-1' } })
    rateGate.mockResolvedValue({ allowed: true })
    company = '  Acme Corp '
    clientRows = []
    clientsResponse = null
    clientsReads = 0
    onClientsRead = () => {}
    inquiries = null
    let rpcCall = 0
    rpcResults = []
    rpc.mockImplementation(async () => rpcResults[rpcCall++] ?? { data: `new-client-${rpcCall}`, error: null, status: 200 })
    serverOverride = {
      rpc,
      from: (table: string) => table === 'website_inquiries'
        ? { select: () => ({ in: () => ({ data: inquiries ?? [{ id: 'inq-1', company, status: 'won', meta: {} }] }) }) }
        : { select: () => clientsQuery(), insert: cookieInsert },
    }
  })

  // The clients INSERT policy needs the Clients edit right, and a session insert would let a Website Leads editor set any clients column;
  // the RPC inserts the name only and stamps the inquiry in the same transaction as its Website Leads check.
  it('creates a new client through the RPC with the trimmed name only, never by a direct clients write', async () => {
    const res = await bulkScaffoldClients(['inq-1'])

    expect(res).toEqual({ ok: true, matched: 0, created: 1, skipped: 0 })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('website_leads_scaffold_client', { p_inquiry_id: 'inq-1', p_name: 'Acme Corp' })
    expect(cookieInsert).not.toHaveBeenCalled()
  })

  // The matched branch used to stamp the inquiry with a plain update and no fresh Website Leads check.
  it('links a matched client through the RPC too (the matched branch is checked in the database)', async () => {
    clientRows = [{ id: 'c1', name: 'Acme Corp' }]

    const res = await bulkScaffoldClients(['inq-1'])

    expect(res).toEqual({ ok: true, matched: 1, created: 0, skipped: 0 })
    expect(rpc).toHaveBeenCalledWith('website_leads_scaffold_client', { p_inquiry_id: 'inq-1', p_client_id: 'c1' })
  })

  it('a second lead of the same company in one run links the client the first one created', async () => {
    inquiries = [
      { id: 'inq-1', company: 'Acme Corp', status: 'won', meta: {} },
      { id: 'inq-2', company: 'acme corp', status: 'won', meta: {} },
    ]

    const res = await bulkScaffoldClients(['inq-1', 'inq-2'])

    expect(res).toEqual({ ok: true, matched: 1, created: 1, skipped: 0 })
    expect(rpc).toHaveBeenNthCalledWith(2, 'website_leads_scaffold_client', { p_inquiry_id: 'inq-2', p_client_id: 'new-client-1' })
  })

  // A new client with a reserved SP name is never created here; the RPC refuses it as well, so a lead the app let through would not add a second row of that name.
  it('creates no client for a won lead named like a reserved SP client', async () => {
    company = 'McDonalds'

    const res = await bulkScaffoldClients(['inq-1'])

    expect(res).toEqual({ ok: true, matched: 0, created: 0, skipped: 1 })
    expect(rpc).not.toHaveBeenCalled()
  })

  // An unreadable client list read as "no clients" would make every lead create a duplicate company.
  it.each([
    ['a database error', { data: null, error: { message: 'boom' } }],
    // supabase-js answers a request that never got a response with { data: null, error: null, status: 0 }: it is not an empty final page
    ['a no-response read (status 0)', { data: null, error: null, status: 0 }],
    ['a non-array payload', { data: {}, error: null, status: 200 }],
  ])('creates nothing and returns an error when the clients read fails with %s', async (_label, response) => {
    clientsResponse = response

    const res = await bulkScaffoldClients(['inq-1'])

    expect(res).toEqual({ ok: false, error: expect.any(String) })
    expect(rpc).not.toHaveBeenCalled()
  })

  // A match outside the first 1,000 clients was missed by the unpaged read, so a duplicate client was created.
  it('matches an existing client that is only on the second page of the clients read', async () => {
    clientRows = bigClients()

    const res = await bulkScaffoldClients(['inq-1'])

    expect(res).toEqual({ ok: true, matched: 1, created: 0, skipped: 0 })
    expect(rpc).toHaveBeenCalledWith('website_leads_scaffold_client', { p_inquiry_id: 'inq-1', p_client_id: 'c9999' })
  })

  // Offset paging: a client deleted from page 1 between the page reads shifts the later rows up, the match is skipped and a duplicate is created.
  it('still sees a match on page 2 when a client is deleted from page 1 between the page reads', async () => {
    clientRows = bigClients()
    onClientsRead = (n) => { if (n === 1) clientRows = clientRows.filter((r) => r.id !== 'c0000') }

    const res = await bulkScaffoldClients(['inq-1'])

    expect(res).toEqual({ ok: true, matched: 1, created: 0, skipped: 0 })
    expect(rpc).toHaveBeenCalledWith('website_leads_scaffold_client', { p_inquiry_id: 'inq-1', p_client_id: 'c9999' })
  })

  // The database refuses an admin who lost the Website Leads right (or was deactivated) mid-run: no further client may be created, and the message must not blame a changed right on a read failure.
  it('stops the run on a 42501 refusal: only the first client is created', async () => {
    inquiries = TWO_LEADS
    rpcResults = [{ data: 'new-client-1', error: null }, { data: null, error: { code: '42501', message: 'not allowed' } }]

    const res = await bulkScaffoldClients(['inq-1', 'inq-2'])

    expect(res).toEqual({ ok: false, error: expect.stringContaining('Could not confirm your Website Leads edit access') })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('stops the run when the lead was already handled, with a message that says so', async () => {
    inquiries = TWO_LEADS
    rpcResults = [{ data: null, error: { code: 'P0001', message: 'website_lead_not_open' } }]

    const res = await bulkScaffoldClients(['inq-1', 'inq-2'])

    expect(res).toEqual({ ok: false, error: expect.stringContaining('already handled') })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  // R6-B1: the database refuses a name or client that is not the locked inquiry's company (e.g. the company was corrected after this run read it). That lead is skipped; the run goes on.
  it('skips a lead the database refuses as not matching its company and carries on with the next one', async () => {
    inquiries = TWO_LEADS
    rpcResults = [{ data: null, error: { code: 'P0001', message: 'website_lead_name_mismatch' } }, { data: 'new-client-2', error: null }]

    const res = await bulkScaffoldClients(['inq-1', 'inq-2'])

    expect(res).toEqual({ ok: true, matched: 0, created: 1, skipped: 1 })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  // An RPC that fails with a database error (or never answers) leaves an unknown outcome: counting it as created and carrying on would hide it.
  it.each([
    ['a database error', { data: null, error: { code: '57014', message: 'boom' } }],
    ['no response (status 0)', { data: null, error: null, status: 0 }],
    ['no id back', { data: null, error: null, status: 200 }],
  ])('stops the run and reports an error when the RPC returns %s', async (_label, result) => {
    inquiries = TWO_LEADS
    rpcResults = [result]
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await bulkScaffoldClients(['inq-1', 'inq-2'])

    expect(res).toEqual({ ok: false, error: expect.stringContaining('check which clients were created') })
    expect(rpc).toHaveBeenCalledTimes(1)
    logged.mockRestore()
  })

  it('creates nothing when the Website Leads gate denies', async () => {
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'no' })

    const res = await bulkScaffoldClients(['inq-1'])

    expect(res).toEqual({ ok: false, error: 'no' })
    expect(rpc).not.toHaveBeenCalled()
  })
})
