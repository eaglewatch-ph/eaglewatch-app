import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as XLSX from 'xlsx'

// "Import Client IDs" server actions (spec §3.3, §5). Pins: the gate runs before any file read or DB call, preview
// rejects bad uploads with fixed sentences, the preview is built from fresh data (INCLUDING inactive companies),
// commit re-validates the plan against fresh data, applies it in ONE rpc, audits ONCE with the rpc's recovery payload,
// and rpc errors reach the user only as fixed sentences.

type Err = { code?: string; message: string; details?: string } | null

const mocks = vi.hoisted(() => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true }) as { ok: true } | { ok: false; error: string }),
  revalidatePath: vi.fn(),
  logAuditEventChecked: vi.fn(async (_input: unknown) => true),
  rpc: vi.fn(),
  from: vi.fn(),
  tables: {} as Record<string, unknown[]>,
  readError: null as Err,
  createClient: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.requireAdminSectionEdit }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, h: (u: { id: string }, ...a: unknown[]) => Promise<unknown>) => (...a: unknown[]) => h({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEventChecked: mocks.logAuditEventChecked,
  AUDIT_ACTIONS: { client: { ids_import: 'client.ids.import' } },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))

import { previewClientIdImport, commitClientIdImport } from '../actions'
import { IMPORT_ERROR_TEXT } from '@/lib/clients/client-identity'
import { IMPORT_MAX_BYTES } from '@/lib/clients/client-id-import-read'
import { toRpcRows, type PlanRow } from '@/lib/clients/client-id-import'

const C1 = '11111111-1111-4111-8111-111111111111'
const C2 = '22222222-2222-4222-8222-222222222222'
const C3 = '33333333-3333-4333-8333-333333333333'
const G1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const csvFile = (body: string, name = 'clients.csv') => new File([body], name, { type: 'text/csv' })
const fdWith = (file: File | null, extra: Record<string, string> = {}) => {
  const fd = new FormData()
  if (file) fd.set('file', file)
  for (const [k, v] of Object.entries(extra)) fd.set(k, v)
  return fd
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireAdminSectionEdit.mockResolvedValue({ ok: true })
  mocks.logAuditEventChecked.mockResolvedValue(true)
  mocks.readError = null
  mocks.tables = {
    // Includes an inactive company: matching and conflict checks must see EVERY company.
    clients: [
      { id: C1, name: 'Acme Corporation', client_number: null, client_group_id: null },
      { id: C2, name: 'Beta Holdings', client_number: null, client_group_id: null },
      { id: C3, name: 'Gamma Retired Ltd', client_number: 7, client_group_id: null, is_active: false },
    ],
    client_groups: [{ id: G1, name: 'Ayala' }],
  }
  // fetchAllRows: select(...).order('id').range(a, b); one short page ends the read.
  mocks.from.mockImplementation((table: string) => ({
    select: vi.fn(() => {
      const q = {
        order: () => q,
        range: async () => (mocks.readError
          ? { data: null, error: mocks.readError, status: 400 }
          : { data: mocks.tables[table] ?? [], error: null, status: 200 }),
      }
      return q
    }),
  }))
  mocks.createClient.mockImplementation(async () => ({ from: mocks.from, rpc: mocks.rpc }))
})

describe('previewClientIdImport', () => {
  it('gate denied: returns the gate text; the file is never read and the database is never touched', async () => {
    mocks.requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    const file = csvFile('Company name,Client ID\nAcme Corporation,101\n')
    const read = vi.spyOn(file, 'arrayBuffer')
    const res = await previewClientIdImport(fdWith(file))
    expect(res).toEqual({ error: 'Read-only access' })
    expect(mocks.requireAdminSectionEdit).toHaveBeenCalledWith('clients', 'import Client IDs')
    expect(read).not.toHaveBeenCalled()
    expect(mocks.createClient).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('no file / empty file', async () => {
    expect(await previewClientIdImport(fdWith(null))).toEqual({ error: 'Choose a file to upload.' })
    expect(await previewClientIdImport(fdWith(csvFile('')))).toEqual({ error: 'Choose a file to upload.' })
  })

  it('over 5 MB is rejected BEFORE the file is read into memory', async () => {
    const big = new File([new Uint8Array(IMPORT_MAX_BYTES + 1)], 'big.csv')
    const read = vi.spyOn(big, 'arrayBuffer')
    expect(await previewClientIdImport(fdWith(big))).toEqual({ error: 'The file is larger than 5 MB.' })
    expect(read).not.toHaveBeenCalled()
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('more than 1,000 data rows -> the fixed split-it sentence', async () => {
    const lines = ['Company name,Client ID']
    for (let i = 0; i < 1001; i++) lines.push(`Company ${i},${i + 1}`)
    expect(await previewClientIdImport(fdWith(csvFile(lines.join('\n'))))).toEqual({
      error: 'The file has more than 1,000 rows. Split it and import each part.',
    })
  })

  it('unreadable file -> the reader’s own fixed message', async () => {
    expect(await previewClientIdImport(fdWith(csvFile('hello', 'notes.txt')))).toEqual({ error: 'Upload a .csv or .xlsx file.' })
  })

  // R3-B1: the reader's sheet list survives a failed read, so the page can show the picker beside the error.
  describe('workbook sheets', () => {
    const xlsxFile = (sheets: [string, unknown[][]][]) => {
      const wb = XLSX.utils.book_new()
      for (const [name, aoa] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name)
      return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], 'clients.xlsx')
    }
    const VALID = [['Company name', 'Client ID'], ['Acme Corporation', 101]]

    it('a blank first sheet: the valid sheet is previewed and reported as the chosen one', async () => {
      const res = await previewClientIdImport(fdWith(xlsxFile([['Sheet1', []], ['Clients', VALID]])))
      if (!('ok' in res) || !res.ok) throw new Error('expected ok')
      expect(res.data.sheets).toEqual(['Sheet1', 'Clients'])
      expect(res.data.sheet).toBe('Clients')
      expect(res.data.preview.plan.map((p) => p.clientId)).toEqual([C1])
    })
    it('no sheet qualifies: the error comes back WITH the sheet list and the sheet it belongs to', async () => {
      const res = await previewClientIdImport(fdWith(xlsxFile([['Sheet1', []], ['Notes', [['one cell']]]])))
      expect(res).toEqual({
        error: 'No header row found. The file needs a row of column names.', sheets: ['Sheet1', 'Notes'], sheet: 'Sheet1',
      })
      expect(mocks.createClient).not.toHaveBeenCalled()
    })
    it('a chosen sheet that fails shows its own error with the list; choosing a valid sheet reads that sheet', async () => {
      const file = xlsxFile([['Sheet1', []], ['Clients', VALID]])
      expect(await previewClientIdImport(fdWith(file, { sheet: 'Sheet1' }))).toEqual({
        error: 'No header row found. The file needs a row of column names.', sheets: ['Sheet1', 'Clients'], sheet: 'Sheet1',
      })
      const ok = await previewClientIdImport(fdWith(file, { sheet: 'Clients' }))
      if (!('ok' in ok) || !ok.ok) throw new Error('expected ok')
      expect(ok.data.sheet).toBe('Clients')
    })
    it('a CSV error carries no sheet list', async () => {
      expect(await previewClientIdImport(fdWith(csvFile('just one cell\n')))).toEqual({
        error: 'No header row found. The file needs a row of column names.',
      })
    })
  })

  it('happy CSV: suggested mapping, a plan, header row, at most 5 sample rows, all companies incl. inactive', async () => {
    const body = ['Company name,Client ID,Group', 'Acme Corporation,101,Ayala', 'Beta Holdings,102,', 'Unknown Co,103,', 'A,1,', 'B,2,', 'C,3,', 'D,4,']
    const res = await previewClientIdImport(fdWith(csvFile(body.join('\n'))))
    if (!('ok' in res) || !res.ok) throw new Error('expected ok')
    expect(res.data.mapping).toEqual({ name: 0, clientNumber: 1, group: 2 })
    expect(res.data.headers).toEqual(['Company name', 'Client ID', 'Group'])
    expect(res.data.headerRowIndex).toBe(0)
    expect(res.data.sample).toHaveLength(5)
    expect(res.data.clients).toHaveLength(3)                       // the inactive company is included
    expect(res.data.groups).toEqual([{ id: G1, name: 'Ayala' }])
    expect(res.data.preview.plan).toHaveLength(2)
    expect(res.data.preview.plan.map((p) => p.clientId).sort()).toEqual([C1, C2].sort())
    expect(res.data.preview.counts.unmatched).toBeGreaterThanOrEqual(1)
    expect(res.data.parsed.rows.length).toBe(7)
    expect(mocks.rpc).not.toHaveBeenCalled()                       // preview writes nothing
  })

  it('a title row above the header is reported through headerRowIndex', async () => {
    const res = await previewClientIdImport(fdWith(csvFile('Client master list\n\nCompany name,Client ID\nAcme Corporation,101\n')))
    if (!('ok' in res) || !res.ok) throw new Error('expected ok')
    expect(res.data.headerRowIndex).toBe(2)
  })

  it('the mapping field overrides the suggestion', async () => {
    const csv = csvFile('Col A,Col B\nAcme Corporation,101\n')
    const res = await previewClientIdImport(fdWith(csv, { mapping: JSON.stringify({ name: 0, clientNumber: 1, group: null }) }))
    if (!('ok' in res) || !res.ok) throw new Error('expected ok')
    expect(res.data.mapping).toEqual({ name: 0, clientNumber: 1, group: null })
    expect(res.data.preview.plan).toHaveLength(1)
    expect(res.data.preview.plan[0]).toMatchObject({ clientId: C1, newNumber: 101 })
  })

  it('an out-of-range / malformed mapping falls back to the suggestion', async () => {
    const res = await previewClientIdImport(fdWith(csvFile('Company name,Client ID\nAcme Corporation,101\n'), { mapping: '{not json' }))
    if (!('ok' in res) || !res.ok) throw new Error('expected ok')
    expect(res.data.mapping).toMatchObject({ name: 0, clientNumber: 1 })
  })

  it('a required column unmapped: still ok, empty plan, so the UI stays on the mapping step', async () => {
    const res = await previewClientIdImport(fdWith(csvFile('Company name,Client ID\nAcme Corporation,101\n'), {
      mapping: JSON.stringify({ name: 0, clientNumber: null, group: null }),
    }))
    if (!('ok' in res) || !res.ok) throw new Error('expected ok')
    expect(res.data.preview.plan).toEqual([])
    expect(res.data.mapping.clientNumber).toBeNull()
    expect(res.data.parsed).toMatchObject({ rows: [], ignoredBlank: 0 })
    expect(res.data.headerRowIndex).toBe(0)
  })

  it('a failed state read fails closed with a fixed sentence', async () => {
    mocks.readError = { code: 'XX000', message: 'deadlock detected somewhere' }
    const res = await previewClientIdImport(fdWith(csvFile('Company name,Client ID\nAcme Corporation,101\n')))
    expect(res).toEqual({ error: 'Could not load the current companies. Try again.' })
    expect(JSON.stringify(res)).not.toContain('deadlock')
  })
})

describe('commitClientIdImport', () => {
  const plan = (): PlanRow[] => [
    { clientId: C1, expectNumber: null, expectGroupId: null, newNumber: 101, group: { kind: 'existing', id: G1, name: 'Ayala' } },
    { clientId: C2, expectNumber: null, expectGroupId: null, newNumber: 102, group: { kind: 'new', name: 'Brand New' } },
  ]
  const payload = {
    importId: '99999999-9999-4999-8999-999999999999',
    createdGroups: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Brand New' }, { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Other New' }],
    companies: [
      { id: C1, beforeNumber: null, afterNumber: 101, beforeGroupId: null, afterGroupId: G1 },
      { id: C2, beforeNumber: null, afterNumber: 102, beforeGroupId: null, afterGroupId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    ],
    updated: 2, groupsCreated: 2, groupsAssigned: 2,
  }

  it('gate denied: returned error, nothing read, no rpc', async () => {
    mocks.requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    expect(await commitClientIdImport({ rows: plan() })).toEqual({ error: 'Read-only access' })
    expect(mocks.createClient).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('bad shape -> invalid sentence, no rpc', async () => {
    expect(await commitClientIdImport({ rows: [] })).toEqual({ error: IMPORT_ERROR_TEXT.invalid })
    expect(await commitClientIdImport({ rows: [{ clientId: 'nope' }] } as never)).toEqual({ error: IMPORT_ERROR_TEXT.invalid })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('stale against fresh data -> stale sentence + stale flag, no rpc', async () => {
    mocks.tables.clients = [
      { id: C1, name: 'Acme Corporation', client_number: 55, client_group_id: null },   // someone set a number since the preview
      { id: C2, name: 'Beta Holdings', client_number: null, client_group_id: null },
    ]
    expect(await commitClientIdImport({ rows: plan() })).toEqual({ error: IMPORT_ERROR_TEXT.stale, stale: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a number already used by a company outside the plan (incl. an inactive one) is caught before the rpc', async () => {
    const rows = plan()
    rows[0] = { ...rows[0], newNumber: 7 }   // C3 (inactive) already holds 7
    expect(await commitClientIdImport({ rows })).toEqual({ error: IMPORT_ERROR_TEXT.stale, stale: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a failed state read -> unknown sentence, no rpc', async () => {
    mocks.readError = { code: 'XX000', message: 'boom' }
    expect(await commitClientIdImport({ rows: plan() })).toEqual({ error: IMPORT_ERROR_TEXT.unknown })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('success: one rpc, ONE audit row carrying the recovery payload, counts from the payload, both pages + the import page revalidated', async () => {
    mocks.rpc.mockResolvedValue({ data: payload, error: null })
    const p = plan()
    const res = await commitClientIdImport({ rows: p })
    expect(res).toEqual({ ok: true, updated: 2, groupsCreated: 2, groupsAssigned: 2, importId: payload.importId, auditFailed: false })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.rpc).toHaveBeenCalledWith('import_client_identifiers', { p_rows: toRpcRows(p) })
    expect(mocks.logAuditEventChecked).toHaveBeenCalledTimes(1)
    expect(mocks.logAuditEventChecked).toHaveBeenCalledWith({
      action: 'client.ids.import',
      resourceType: 'client_import',
      resourceId: payload.importId,
      metadata: { importId: payload.importId, createdGroups: payload.createdGroups, companies: payload.companies },
    })
    const paths = mocks.revalidatePath.mock.calls.map((c) => c[0])
    expect(paths).toEqual(expect.arrayContaining([
      '/dashboard/admin/clients/companies',
      '/dashboard/admin/clients/companies/groups',
      '/dashboard/admin/clients/companies/import',
    ]))
  })

  it('several new groups: the rpc’s afterGroupId values are passed to the audit row untouched', async () => {
    mocks.rpc.mockResolvedValue({ data: payload, error: null })
    await commitClientIdImport({ rows: plan() })
    const meta = (mocks.logAuditEventChecked.mock.calls[0][0] as { metadata: { companies: unknown; createdGroups: unknown } }).metadata
    expect(meta.companies).toBe(payload.companies)
    expect(meta.createdGroups).toBe(payload.createdGroups)
  })

  it('audit write fails after the commit: auditFailed true and a constant-message console.error with the import id', async () => {
    mocks.rpc.mockResolvedValue({ data: payload, error: null })
    mocks.logAuditEventChecked.mockResolvedValue(false)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await commitClientIdImport({ rows: plan() })
    expect(res).toMatchObject({ ok: true, auditFailed: true })
    expect(spy).toHaveBeenCalledWith('[client-ids import] audit write failed', { import_id: payload.importId })
    spy.mockRestore()
  })

  describe('rpc errors map to fixed sentences', () => {
    const cases: [string, { code: string; message: string; details?: string }, unknown][] = [
      ['stale', { code: 'P0001', message: 'client_ids_import_stale' }, { error: IMPORT_ERROR_TEXT.stale, stale: true }],
      ['taken (real 23505 shape)', {
        code: '23505', message: 'duplicate key value violates unique constraint "clients_client_number_key"',
        details: 'Key (client_number)=(101) already exists.',
      }, { error: IMPORT_ERROR_TEXT.taken, stale: true }],
      ['busy (deadlock)', { code: '40P01', message: 'deadlock detected' }, { error: IMPORT_ERROR_TEXT.busy }],
      ['denied', { code: '42501', message: 'permission denied for function' }, { error: IMPORT_ERROR_TEXT.denied }],
      ['invalid', { code: '22023', message: 'client_ids_import_invalid' }, { error: IMPORT_ERROR_TEXT.invalid }],
      ['unknown', { code: 'XX000', message: 'something odd' }, { error: IMPORT_ERROR_TEXT.unknown }],
    ]
    it.each(cases)('%s', async (_n, error, expected) => {
      mocks.rpc.mockResolvedValue({ data: null, error })
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const res = await commitClientIdImport({ rows: plan() })
      expect(res).toEqual(expected)
      expect(JSON.stringify(res)).not.toContain('deadlock')
      expect(mocks.logAuditEventChecked).not.toHaveBeenCalled()
      expect(mocks.revalidatePath).not.toHaveBeenCalled()
      spy.mockRestore()
    })
  })
})
