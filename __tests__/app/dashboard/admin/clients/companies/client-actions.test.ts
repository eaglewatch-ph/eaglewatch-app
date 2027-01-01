import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// addClient / updateClient / deleteClient RETURN `{ error }` — returned data is NOT redacted by Next in
// production, so raw database text there reaches the user's screen. They must return neutral copy and
// log the real error server-side. The one user-meaningful database failure (deleting a client that other
// records still reference, 23503) keeps a specific friendly message.

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  writeResult: { error: null as null | { message: string; code?: string; details?: string } },
  beforeRow: null as null | Record<string, unknown>,
  beforeError: null as null | { message: string },
  holder: null as null | { name: string },
  holderError: null as null | { message: string },
  reread: null as null | Record<string, unknown>,
  writtenRows: [{ id: 'c1' }] as { id: string }[],
  updEq: vi.fn(),
  updIs: vi.fn(),
  logAudit: vi.fn(async (..._args: unknown[]) => undefined),
  screeningError: null as null | Error,
  from: vi.fn(),
  serverFrom: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  eq: vi.fn(),
  requireSectionEdit: vi.fn(),
  upsertScreening: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin-1' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: mocks.requireSectionEdit,
  requireSectionView: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(), canViewSection: vi.fn(() => true) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.logAudit,
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))
vi.mock('@/lib/screening/data', () => ({
  upsertScreeningCriteriaFromForm: async (...a: unknown[]) => {
    mocks.upsertScreening(...a)
    if (mocks.screeningError) throw mocks.screeningError
  },
}))
vi.mock('@/lib/experience/load', () => ({ loadExperienceData: vi.fn() }))
// The pre-update snapshot holds the recipient lists and is read with the server's client.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      mocks.serverFrom(table)
      return { select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mocks.beforeRow, error: mocks.beforeError }) }) }) }
    },
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      mocks.from(table)
      return {
        insert: (payload: unknown) => { mocks.insert(payload); return Promise.resolve(mocks.writeResult) },
        update: (payload: unknown) => {
          mocks.update(payload)
          const chain = {
            eq: (...a: unknown[]) => { mocks.updEq(...a); return chain },
            is: (...a: unknown[]) => { mocks.updIs(...a); return chain },
            select: () => Promise.resolve({ data: mocks.writtenRows, error: mocks.writeResult.error }),
          }
          return chain
        },
        delete: () => ({ eq: (...a: unknown[]) => { mocks.eq(...a); return Promise.resolve(mocks.writeResult) } }),
        select: (cols: string) => ({
          eq: (col: string) => ({
            // A select naming the recipient lists is not served by this client.
            single: () => Promise.resolve(cols.includes('client_email_')
              ? { data: null, error: { message: 'unexpected read of recipient lists on the login client' } }
              : { data: mocks.beforeRow, error: mocks.beforeError }),
            maybeSingle: () => Promise.resolve(col === 'client_number' ? { data: mocks.holder, error: mocks.holderError } : { data: mocks.reread }),
          }),
        }),
      }
    },
  }),
}))

import { addClient, updateClient, deleteClient } from '@/app/dashboard/admin/clients/companies/actions'

const form = () => {
  const fd = new FormData()
  fd.set('name', 'Acme Corp')
  return fd
}
const RAW = 'canceling statement due to statement timeout'
const PATH = '/dashboard/admin/clients/companies'

let consoleError: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.writeResult.error = null
  mocks.beforeRow = null
  mocks.beforeError = null
  mocks.holder = null
  mocks.holderError = null
  mocks.reread = null
  mocks.writtenRows = [{ id: 'c1' }]
  mocks.screeningError = null
  mocks.requireSectionEdit.mockResolvedValue({ ok: true })
})
afterEach(() => { consoleError.mockRestore() })

describe.each([
  ['addClient', () => addClient(form()), 'Could not add this client. Reload and try again.'],
  ['updateClient', () => updateClient('c1', form()), 'Could not save this client. Reload and try again.'],
  ['deleteClient', () => deleteClient('c1'), 'Could not delete this client. Reload and try again.'],
] as const)('%s', (name, run, neutral) => {
  it('returns { ok: true } and revalidates when the write succeeds', async () => {
    await expect(run()).resolves.toEqual({ ok: true })
    expect(mocks.from).toHaveBeenCalledWith('clients')
    expect(mocks.revalidatePath).toHaveBeenCalledWith(PATH)
  })

  it('returns neutral copy (no raw DB text), logs the real error, and does not revalidate', async () => {
    mocks.writeResult.error = { message: RAW, code: '57014' }
    const res = await run()
    expect(res).toEqual({ error: neutral })
    expect(JSON.stringify(res)).not.toMatch(/statement timeout/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(consoleError.mock.calls[0])).toContain(RAW)
  })

  it('a gate denial returns its own message before touching the table', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    await expect(run()).resolves.toEqual({ error: 'Read-only access' })
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.serverFrom).not.toHaveBeenCalled()
  })
})

describe('deleteClient with records still linked to the client', () => {
  it('keeps a specific friendly message for the FK violation (23503), still logs the real error, does not revalidate', async () => {
    mocks.writeResult.error = { message: 'update or delete on table "clients" violates foreign key constraint "dmc_documents_client_id_fkey"', code: '23503' }
    const res = await deleteClient('c1')
    expect(res).toEqual({ error: 'This client still has linked records (such as DMC documents or incident reports), so it cannot be deleted.' })
    expect(JSON.stringify(res)).not.toMatch(/foreign key|dmc_documents/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledTimes(1)
  })
})

describe('updateClient screening-criteria failure', () => {
  it('keeps the "Client saved, but…" framing with a neutral tail (no raw error text), logs the real error, and still revalidates', async () => {
    mocks.screeningError = new Error('insert or update on table "screening_criteria" violates check constraint "min_age_chk"')
    const res = await updateClient('c1', form())
    expect(res).toEqual({ error: 'Client saved, but screening criteria could not be saved. Open the client and try again.' })
    expect(JSON.stringify(res)).not.toMatch(/violates|min_age_chk|screening_criteria"/)
    expect(mocks.revalidatePath).toHaveBeenCalledWith(PATH)
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect((consoleError.mock.calls[0][1] as { error: Error }).error.message).toContain('min_age_chk')
  })
})

describe('validation messages that are ours pass through unchanged', () => {
  it('addClient without a name', async () => {
    const fd = new FormData(); fd.set('name', '  ')
    await expect(addClient(fd)).resolves.toEqual({ error: 'Client name is required' })
    expect(mocks.from).not.toHaveBeenCalled()
  })
  it('updateClient with an invalid recipient address', async () => {
    const fd = form(); fd.set('client_email_recipients', 'not-an-email')
    const res = await updateClient('c1', fd)
    expect(res).toEqual({ error: '1 invalid recipient address(es): not-an-email' })
    expect(mocks.from).not.toHaveBeenCalled()
  })
})

describe('Client ID and group fields', () => {
  const G = 'c3c3c3c3-0000-4000-8000-000000000001'
  const stored = { client_email_recipients: [], client_email_cc: [], client_email_bcc: [], ddo_email_paused: false,
    ddo_auto_email_enabled: false, ddo_email_day: null, client_number: 53, client_group_id: G }
  beforeEach(() => { mocks.beforeRow = { ...stored } })

  it('name-only FormData leaves both untouched and audits neither', async () => {
    await expect(updateClient('c1', form())).resolves.toEqual({ ok: true })
    const payload = mocks.update.mock.calls[0][0] as Record<string, unknown>
    expect('client_number' in payload).toBe(false)
    expect('client_group_id' in payload).toBe(false)
    const fields = (mocks.logAudit.mock.calls[0]?.[0] as { metadata?: { fields: string[] } } | undefined)?.metadata?.fields ?? []
    expect(fields).not.toContain('client_number')
    expect(fields).not.toContain('client_group_id')
  })
  it('blank Client ID clears the number, keeps the group', async () => {
    const fd = form(); fd.set('client_number', '')
    await updateClient('c1', fd)
    const payload = mocks.update.mock.calls[0][0] as Record<string, unknown>
    expect(payload.client_number).toBeNull()
    expect('client_group_id' in payload).toBe(false)
    expect((mocks.logAudit.mock.calls[0][0] as { metadata: { fields: string[] } }).metadata.fields).toEqual(['client_number'])
  })
  it('blank group clears the group, keeps the number', async () => {
    const fd = form(); fd.set('client_group_id', '')
    await updateClient('c1', fd)
    const payload = mocks.update.mock.calls[0][0] as Record<string, unknown>
    expect(payload.client_group_id).toBeNull()
    expect('client_number' in payload).toBe(false)
  })
  it('a value sets', async () => {
    const fd = form(); fd.set('client_number', '0131')
    await updateClient('c1', fd)
    expect((mocks.update.mock.calls[0][0] as Record<string, unknown>).client_number).toBe(131)
  })
  it('invalid text errors before any write', async () => {
    const fd = form(); fd.set('client_number', '13x')
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'Client ID must be a whole number greater than 0' })
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it('stale seeds (an import landed after the form opened) are refused, nothing written (Review Focus 3)', async () => {
    const fd = form(); fd.set('client_number', ''); fd.set('client_number_seed', ''); fd.set('client_group_id_seed', '')
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'This company changed since you opened it. Reload.' })
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it('matching seeds save', async () => {
    const fd = form(); fd.set('client_number', '54'); fd.set('client_number_seed', '53'); fd.set('client_group_id_seed', G)
    await expect(updateClient('c1', fd)).resolves.toEqual({ ok: true })
  })
  it('seeds match the snapshot but the write matches no row, re-read shows the number moved: refused as changed', async () => {
    mocks.writtenRows = []
    mocks.reread = { client_number: 54, client_group_id: G }
    const fd = form(); fd.set('client_number_seed', '53'); fd.set('client_group_id_seed', G)
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'This company changed since you opened it. Reload.' })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
  it('write matches no row but the re-read equals the seeds (RLS filtered): generic save text', async () => {
    mocks.writtenRows = []
    mocks.reread = { client_number: 53, client_group_id: G }
    const fd = form(); fd.set('client_number_seed', '53'); fd.set('client_group_id_seed', G)
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'Could not save this client. Reload and try again.' })
  })
  it('seeds present and the snapshot read errors: generic text, update never called', async () => {
    mocks.beforeRow = null
    mocks.beforeError = { message: 'boom' }
    const fd = form(); fd.set('client_number_seed', '53'); fd.set('client_group_id_seed', G)
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'Could not save this client. Reload and try again.' })
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it('seeded update carries the expected values as eq predicates', async () => {
    const fd = form(); fd.set('client_number_seed', '53'); fd.set('client_group_id_seed', G)
    await updateClient('c1', fd)
    expect(mocks.updEq).toHaveBeenCalledWith('client_number', 53)
    expect(mocks.updEq).toHaveBeenCalledWith('client_group_id', G)
  })
  it('blank seeds carry is-null predicates', async () => {
    mocks.beforeRow = { ...stored, client_number: null, client_group_id: null }
    const fd = form(); fd.set('client_number_seed', ''); fd.set('client_group_id_seed', '')
    await updateClient('c1', fd)
    expect(mocks.updIs).toHaveBeenCalledWith('client_number', null)
    expect(mocks.updIs).toHaveBeenCalledWith('client_group_id', null)
  })
  it('no seeds: no extra predicates', async () => {
    await updateClient('c1', form())
    expect(mocks.updEq).toHaveBeenCalledTimes(1)
    expect(mocks.updIs).not.toHaveBeenCalled()
  })
  it('duplicate Client ID names the holder (real PostgREST error shape)', async () => {
    mocks.writeResult.error = { message: 'duplicate key value violates unique constraint "clients_client_number_key"', code: '23505', details: 'Key (client_number)=(53) already exists.' }
    mocks.holder = { name: 'Omega Healthcare' }
    const fd = form(); fd.set('client_number', '53')
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'Client ID 53 is already used by Omega Healthcare.' })
  })
  it('a bare 23505 on another constraint keeps the generic text', async () => {
    mocks.writeResult.error = { code: '23505', message: 'duplicate key value violates unique constraint "clients_name_key"' }
    await expect(updateClient('c1', form())).resolves.toEqual({ error: 'Could not save this client. Reload and try again.' })
  })
  it('23503 on the group FK (Review Focus 4)', async () => {
    mocks.writeResult.error = { code: '23503', message: 'insert or update on table "clients" violates foreign key constraint "clients_client_group_id_fkey"' }
    const fd = form(); fd.set('client_group_id', 'c3c3c3c3-0000-4000-8000-000000000009')
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'That group no longer exists. Reload and pick another.' })
  })
  it('addClient inserts both (blank -> null)', async () => {
    const fd = form(); fd.set('client_number', '7'); fd.set('client_group_id', '')
    await addClient(fd)
    expect(mocks.insert.mock.calls[0][0]).toMatchObject({ client_number: 7, client_group_id: null })
    await addClient(form())
    expect(mocks.insert.mock.calls[1][0]).toMatchObject({ client_number: null, client_group_id: null })
  })
  it('a failed holder lookup logs a constant message and falls back to the generic text (A5)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.writeResult.error = { message: 'duplicate key value violates unique constraint "clients_client_number_key"', code: '23505', details: 'Key (client_number)=(53) already exists.' }
    mocks.holderError = { message: 'boom' }
    const fd = form(); fd.set('client_number', '53')
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'Client ID 53 is already used by another company.' })
    expect(err).toHaveBeenCalledWith('[client identity] holder lookup failed', { error: { message: 'boom' } })
    err.mockRestore()
  })
  it('addClient duplicate names the holder', async () => {
    mocks.writeResult.error = { message: 'duplicate key value violates unique constraint "clients_client_number_key"', code: '23505', details: 'Key (client_number)=(53) already exists.' }
    mocks.holder = { name: 'Omega Healthcare' }
    const fd = form(); fd.set('client_number', '53')
    await expect(addClient(fd)).resolves.toEqual({ error: 'Client ID 53 is already used by Omega Healthcare.' })
  })
})

// The McDonald's / Planet Sports SP inspection forms file under the earliest client row of those exact names, so a rename of that row
// (an admin "correcting" McDonalds to McDonald's) or of another row onto the name would stop or re-point every SP filing.
// Failure caught: the database refuses a second client under a reserved name (23514), which addClient showed as the retry copy.
describe('addClient — the reserved SP inspection client names', () => {
  const MSG = "This company's name is used by the McDonald's and Planet Sports inspection forms and can't be changed here. Ask the developers."
  it.each(['McDonalds', 'Planet Sports'])('adding a client named %s is refused up front and nothing is inserted', async (reserved) => {
    const fd = new FormData(); fd.set('name', reserved)
    await expect(addClient(fd)).resolves.toEqual({ error: MSG })
    expect(mocks.insert).not.toHaveBeenCalled()
  })
})

describe('updateClient — the reserved SP inspection client names', () => {
  const MSG = "This company's name is used by the McDonald's and Planet Sports inspection forms and can't be changed here. Ask the developers."
  const named = (name: string) => { const fd = new FormData(); fd.set('name', name); return fd }
  it.each([['McDonalds', "McDonald's"], ['Planet Sports', 'Planet Sports Inc']])('renaming %s away is refused and nothing is written', async (current, next) => {
    mocks.beforeRow = { name: current }
    await expect(updateClient('c1', named(next))).resolves.toEqual({ error: MSG })
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it.each(['McDonalds', 'Planet Sports'])('renaming another client ONTO %s is refused and nothing is written', async (reserved) => {
    mocks.beforeRow = { name: 'Acme Corp' }
    await expect(updateClient('c1', named(reserved))).resolves.toEqual({ error: MSG })
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it('an unrelated rename still saves', async () => {
    mocks.beforeRow = { name: 'Acme Corp' }
    await expect(updateClient('c1', named('Acme Corporation'))).resolves.toEqual({ ok: true })
    expect(mocks.update).toHaveBeenCalledTimes(1)
  })
  it('editing the McDonalds row while keeping its name still saves', async () => {
    mocks.beforeRow = { name: 'McDonalds' }
    await expect(updateClient('c1', named('McDonalds'))).resolves.toEqual({ ok: true })
    expect(mocks.update).toHaveBeenCalledTimes(1)
  })
  it('a failed snapshot read cannot prove the name is unchanged: refused with the generic copy, nothing written', async () => {
    mocks.beforeError = { message: 'boom' }
    await expect(updateClient('c1', named('McDonalds'))).resolves.toEqual({ error: 'Could not save this client. Reload and try again.' })
    expect(mocks.update).not.toHaveBeenCalled()
  })
})

// Deleting a reserved SP client (a button in the Companies table) would null every store's client_id and stop all SP filing, like a rename.
describe('deleteClient — the reserved SP inspection client names', () => {
  const MSG = "This company's name is used by the McDonald's and Planet Sports inspection forms and can't be changed here. Ask the developers."
  it.each(['McDonalds', 'Planet Sports'])('deleting %s is refused and nothing is deleted', async (reserved) => {
    mocks.beforeRow = { name: reserved }
    await expect(deleteClient('c1')).resolves.toEqual({ error: MSG })
    expect(mocks.eq).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
  it('a failed name read cannot prove the client is not reserved: refused with the generic copy, nothing deleted', async () => {
    mocks.beforeError = { message: 'boom' }
    await expect(deleteClient('c1')).resolves.toEqual({ error: 'Could not delete this client. Reload and try again.' })
    expect(mocks.eq).not.toHaveBeenCalled()
  })
  it('an ordinary client still deletes', async () => {
    mocks.beforeRow = { name: 'Acme Corp' }
    await expect(deleteClient('c1')).resolves.toEqual({ ok: true })
    expect(mocks.eq).toHaveBeenCalledWith('id', 'c1')
  })
})

// The "UIRs required" switch. The flag is written ONLY by the edit form, which sends the value it opened with.
describe('UIRs required switch (seed-gated write)', () => {
  const stored = { client_email_recipients: [], client_email_cc: [], client_email_bcc: [], ddo_email_paused: false,
    ddo_auto_email_enabled: false, ddo_email_day: null, client_number: null, client_group_id: null, uirs_required: true }
  beforeEach(() => { mocks.beforeRow = { ...stored } })
  const payloadOf = () => mocks.update.mock.calls[0][0] as Record<string, unknown>
  const auditFields = () => (mocks.logAudit.mock.calls[0]?.[0] as { metadata?: { fields: string[] } } | undefined)?.metadata?.fields ?? []

  it('a post WITHOUT the seed leaves the flag untouched: McDonald\'s stays ON (an unseeded save must not switch it off by omission)', async () => {
    await expect(updateClient('c1', form())).resolves.toEqual({ ok: true })
    expect('uirs_required' in payloadOf()).toBe(false)
    expect('uirs_required_since' in payloadOf()).toBe(false)
    expect(mocks.updEq).not.toHaveBeenCalledWith('uirs_required', expect.anything())
    expect(auditFields()).not.toContain('uirs_required')
  })
  it('a seeded post carries the flag, the expected value as an eq predicate, the audit field, and never uirs_required_since', async () => {
    const fd = form(); fd.set('uirs_required_seed', 'true') // checkbox absent = unticked
    await expect(updateClient('c1', fd)).resolves.toEqual({ ok: true })
    expect(payloadOf().uirs_required).toBe(false)
    expect('uirs_required_since' in payloadOf()).toBe(false)
    expect(mocks.updEq).toHaveBeenCalledWith('uirs_required', true)
    expect(auditFields()).toEqual(['uirs_required'])
  })
  it('a seeded, ticked post keeps the flag ON and audits nothing for it', async () => {
    const fd = form(); fd.set('uirs_required_seed', 'true'); fd.set('uirs_required', 'on')
    await updateClient('c1', fd)
    expect(payloadOf().uirs_required).toBe(true)
    expect(auditFields()).not.toContain('uirs_required')
  })
  it('a stale form (the switch was changed after it opened) is refused with the existing reload text, nothing written', async () => {
    const fd = form(); fd.set('uirs_required_seed', 'false'); fd.set('uirs_required', 'on')
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'This company changed since you opened it. Reload.' })
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it('the switch moves between the read and the write (no row matches, re-read differs): refused as changed', async () => {
    mocks.writtenRows = []
    mocks.reread = { client_number: null, client_group_id: null, uirs_required: false }
    const fd = form(); fd.set('uirs_required_seed', 'true')
    await expect(updateClient('c1', fd)).resolves.toEqual({ error: 'This company changed since you opened it. Reload.' })
  })
})
