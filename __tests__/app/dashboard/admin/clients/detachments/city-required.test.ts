import { beforeEach, describe, expect, it, vi } from 'vitest'

// The City combobox's proxy input is `required`, but a server action is its own
// endpoint: createDetachment / updateDetachment must refuse a missing or blank
// city themselves, before any write.

const mocks = vi.hoisted(() => ({
  // Extra columns on the stored row the update reads first (e.g. its current batch_id).
  stored: {} as Record<string, unknown>,
  insert: vi.fn(),
  update: vi.fn(),
  from: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin-1' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'admin-1' } })),
}))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: async () => [], notifyAfterIDOFWrite: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))

// Chainable, thenable builder; every table touch is recorded through `from`,
// insert/update separately so the assertions can name the write that must not happen.
function makeClient() {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'delete', 'eq', 'in', 'is', 'not', 'order', 'limit']) q[m] = () => q
  q.insert = (...a: unknown[]) => { mocks.insert(...a); return q }
  // An update that succeeds returns its row.
  q.update = (...a: unknown[]) => {
    mocks.update(...a)
    const write: Record<string, unknown> = { then: (resolve: (v: unknown) => unknown) => resolve({ data: [{ id: 'det-1' }], error: null }) }
    write.eq = write.select = () => write
    return write
  }
  // The stored row's lifecycle triple equals what fields() posts (operational, start 2026-01-05, no end date), so an edit that
  // changes only the city leaves the lifecycle untouched and never calls the lifecycle RPC.
  q.single = async () => ({ data: { id: 'new-id', area: 'NCR', status: 'operational', start_date: '2026-01-05', end_date: null, ...mocks.stored }, error: null })
  q.maybeSingle = async () => ({ data: null, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null })
  return {
    from: (...a: unknown[]) => {
      mocks.from(...a)
      // createDetachment reads every picked person back before it writes.
      if (a[0] === 'employees') return { select: () => ({ in: async () => ({ data: [{ id: 'sup-1', status: 'on_duty' }], error: null }) }) }
      return q
    },
    rpc: async () => ({ data: [], error: null }),
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => makeClient(),
}))

import { createDetachment, updateDetachment } from '@/app/dashboard/admin/clients/detachments/actions'
import { readRequirementValues } from '@/lib/client-requirements/parse'
import { openedFormValues } from '@/lib/detachments/opened-values'

// A COMPLETE, valid submission: every field DetachmentForm posts (names as in the form), with
// realistic values. Only `city` varies per test, so a refusal can only be about the city and
// the "city present" cases exercise the real write path rather than failing on some other field.
function fields(): Record<string, string> {
  return {
    detachment_id: '412',
    status: 'operational',
    client_id: 'client-1',
    batch_id: 'batch-1',
    name: 'Site A',
    area: 'NCR',
    address_1: '12 Sample St.',
    address_2: 'Brgy. Sample',
    reliever_ratio: '4:1',
    ddo_shift_hours: '12',
    email: 'site-a@example.com',
    shift_cutoff_time: '06:00',
    start_date: '2026-01-05',
    end_date: '',
    map_embed_url: '',
    height_req: '',
    education_req: 'College level',
    uniform_type: 'Type A',
    additional_req: '',
    primary_contact: 'Juan Dela Cruz',
    contact_number: '09171234567',
    ojt_days: '14',
    min_years_experience: '1',
    client_email_recipients: 'ops@example.com',
    remarks: '',
    dar_submit_deadline_minutes: '120',
    timekeeping_mode: 'phone_soundoff',
    md_bdo_pattern: '4:1',
    dmc_signatory_name: 'Maria Santos',
    dmc_signatory_title: 'Store Manager',
    dmc_signatory_email: 'maria@example.com',
    dmc_signatory_phone: '09181234567',
    ddo_email_day: '',
    photo_url: '', // hidden input the form always posts; empty = no photo selected
    dtr_filing_start_date: '', // optional date input, posted blank when unset
    requirements_opened: JSON.stringify(readRequirementValues(() => null)), // the edit form's hidden baseline
  }
}
// A first manhours line and one supervisor, which createDetachment requires for an active store.
const SETUP: Record<string, string> = {
  first_line_post_type: 'permanent', first_line_start_date: '2026-01-05', first_line_mon_ds_count: '1',
  supervisor_ids: 'sup-1', supervisor_positions: 'Supervisor',
}
function form(city: string | null): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries({ ...fields(), ...SETUP })) fd.set(k, v)
  fd.set('detachment_opened', JSON.stringify(openedFormValues(mocks.stored, null))) // the edit form opened on the stored row
  if (city !== null) fd.set('city', city)
  return fd
}

// What useActionState hands the action on a resubmit: the previous attempt's result
// (a refused first try), not an empty object.
const PREV = { error: 'Name is required.' }

beforeEach(() => {
  mocks.insert.mockClear()
  mocks.update.mockClear()
  mocks.from.mockClear()
  mocks.stored = {}
})

describe('detachment actions — city is required server-side', () => {
  it.each([
    ['missing', null],
    ['whitespace-only', '   '],
    ['empty', ''],
  ])('createDetachment rejects a %s city and writes nothing', async (_label, city) => {
    const res = await createDetachment(PREV, form(city))
    expect(res).toEqual({ error: 'City is required.' })
    expect(mocks.insert).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', null],
    ['whitespace-only', '   '],
    ['empty', ''],
  ])('updateDetachment rejects a %s city and writes nothing', async (_label, city) => {
    const res = await updateDetachment('det-1', PREV, form(city))
    expect(res).toEqual({ error: 'City is required.' })
    expect(mocks.insert).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('a present city is stored: createDetachment writes it (the guard is not vacuous)', async () => {
    const res = await createDetachment(PREV, form('Taytay'))
    expect(res).not.toEqual({ error: 'City is required.' })
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ name: 'Site A', city: 'Taytay' }))
  })

  it('a present city is stored: updateDetachment writes it (the guard is not vacuous)', async () => {
    const res = await updateDetachment('det-1', PREV, form('Taytay'))
    expect(res).not.toEqual({ error: 'City is required.' })
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ name: 'Site A', city: 'Taytay' }))
  })

  it('surrounding spaces on a present city are trimmed before the write', async () => {
    await updateDetachment('det-1', PREV, form('  Taytay  '))
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ city: 'Taytay' }))
  })
})

// Every store needs a payroll batch: the DMC page resolves its period through the store's batch, and a
// store saved without one lands on "Period not found ... batch (unknown)". The select is `required`, but a
// server action is its own endpoint.
const BATCH_ERROR = 'Choose a payroll batch for this store. The DMC and payroll periods need it.'
function formWithBatch(batch: string | null): FormData {
  const fd = form('Taytay')
  if (batch === null) fd.delete('batch_id')
  else fd.set('batch_id', batch)
  return fd
}

describe('detachment actions — payroll batch is required server-side', () => {
  it.each([
    ['missing', null],
    ['empty', ''],
  ])('createDetachment rejects a %s batch and writes nothing', async (_label, batch) => {
    const res = await createDetachment(PREV, formWithBatch(batch))
    expect(res).toEqual({ error: BATCH_ERROR })
    expect(mocks.insert).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', null],
    ['empty', ''],
  ])('updateDetachment rejects a %s batch and writes nothing', async (_label, batch) => {
    const res = await updateDetachment('det-1', PREV, formWithBatch(batch))
    expect(res).toEqual({ error: BATCH_ERROR })
    expect(mocks.insert).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  // #2419: the IDOF import stub creates a store with no batch; every later form save (a remark, a name fix) was refused.
  it('updateDetachment lets a store that has no batch yet save with the batch left empty (grandfathered, like unchanged phones)', async () => {
    mocks.stored = { batch_id: null }
    const res = await updateDetachment('det-1', PREV, formWithBatch(''))
    expect(res).not.toEqual({ error: BATCH_ERROR })
    // The column is left out of the write, so a batch another admin assigned since the read is not erased.
    expect(mocks.update).toHaveBeenCalledWith(expect.not.objectContaining({ batch_id: expect.anything() }))
    expect(Object.keys(mocks.update.mock.calls[0][0])).not.toContain('batch_id')
  })

  it('updateDetachment still refuses clearing the batch of a store that has one', async () => {
    mocks.stored = { batch_id: 'batch-1' }
    const res = await updateDetachment('det-1', PREV, formWithBatch(''))
    expect(res).toEqual({ error: BATCH_ERROR })
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('a chosen batch is stored: createDetachment and updateDetachment both write it', async () => {
    const created = await createDetachment(PREV, formWithBatch('batch-7'))
    expect(created).not.toEqual({ error: BATCH_ERROR })
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ batch_id: 'batch-7' }))
    const updated = await updateDetachment('det-1', PREV, formWithBatch('batch-7'))
    expect(updated).not.toEqual({ error: BATCH_ERROR })
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ batch_id: 'batch-7' }))
  })
})
