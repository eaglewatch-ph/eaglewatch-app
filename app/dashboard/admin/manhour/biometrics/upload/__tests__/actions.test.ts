import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as XLSX from 'xlsx'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

// Biometrics upload action: a legacy .xls is refused BEFORE any parsing or database call, an unreadable workbook gets a
// fixed sentence. Its only caller (UploadForm) pushes to the batch page on success and never refreshes, so on Next 16 the
// action itself revalidates the biometrics list on success; a refusal revalidates nothing.

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => ({})),
  requireSectionEdit: vi.fn(async () => ({ ok: true }) as { ok: true } | { ok: false; error: string }),
  from: vi.fn(),
  storageUpload: vi.fn(),
  logAuditEvent: vi.fn(async (_input: unknown) => undefined),
  sheetJsRead: vi.fn(() => { throw new Error('SheetJS XLSX.read was called on an upload') }),
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({ requireAdmin: mocks.requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: mocks.from, auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ storage: { from: () => ({ upload: mocks.storageUpload }) } }) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.logAuditEvent,
  AUDIT_ACTIONS: { biometric: { csv_upload: 'biometric.csv.upload' } },
}))
vi.mock('xlsx', async (importOriginal) => ({ ...(await importOriginal<typeof import('xlsx')>()), read: mocks.sheetJsRead }))

import { importBiometricExport } from '../actions'
import { XLS_REFUSED } from '@/lib/biometrics/import-csv'

const fd = (file: File | null) => {
  const f = new FormData()
  f.set('detachment_id', 'd1')
  f.set('period_start', '2026-02-01')
  f.set('period_end', '2026-02-28')
  if (file) f.set('file', file)
  return f
}

// A query-builder stand-in: every chained call returns itself; the awaited/terminal result is { data, error }.
function chain(result: { data: unknown; error: unknown }) {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'insert', 'update', 'eq', 'order', 'range', 'in', 'is', 'gte', 'lte']) q[m] = () => q
  q.maybeSingle = async () => result
  q.single = async () => result
  q.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res)
  return q
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireSectionEdit.mockResolvedValue({ ok: true })
})

describe('importBiometricExport: revalidate on success', () => {
  it('reaches revalidatePath (its caller only pushes)', () => {
    expect(analyzeFile('app/dashboard/admin/manhour/biometrics/upload/actions.ts').reaches('importBiometricExport', 'revalidatePath')).toBe(true)
  })

  it('every { ok: true } return is preceded by a revalidate of the biometrics list', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('app/dashboard/admin/manhour/biometrics/upload/actions.ts', 'utf8')
    const okReturns = src.match(/return \{ ok: true/g) ?? []
    const revalidates = src.match(/revalidatePath\('\/dashboard\/admin\/manhour\/biometrics'\)\s*\n\s*return \{ ok: true/g) ?? []
    expect(okReturns.length).toBeGreaterThan(0)
    expect(revalidates.length).toBe(okReturns.length)
  })

  it('a refused upload revalidates nothing', async () => {
    await importBiometricExport(fd(new File([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])], 'export.xls')))
    await importBiometricExport(fd(null))
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('importBiometricExport: file refusals', () => {
  it('refuses a .xls with the Save-As message before any database call or parsing', async () => {
    const res = await importBiometricExport(fd(new File([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])], 'export.xls')))
    expect(res).toEqual({ ok: false, error: XLS_REFUSED })
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.storageUpload).not.toHaveBeenCalled()
    expect(mocks.sheetJsRead).not.toHaveBeenCalled()
  })

  it('refuses a .xls even when the bytes are really an .xlsx (the name decides, nothing is parsed)', async () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['User ID']]), 'Sheet1')
    const bytes = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer)
    const res = await importBiometricExport(fd(new File([bytes], 'export.XLS')))
    expect(res).toEqual({ ok: false, error: XLS_REFUSED })
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('answers an unreadable .xlsx with a fixed sentence, not exception text', async () => {
    mocks.from.mockReturnValue(chain({ data: { id: 'd1', name: 'Det', timekeeping_mode: 'biometrics' }, error: null }))
    const res = await importBiometricExport(fd(new File(['not a zip at all'], 'export.xlsx')))
    expect(res).toEqual({ ok: false, error: 'Could not read this file. Save it again as .xlsx or .csv and retry.' })
    expect(mocks.storageUpload).not.toHaveBeenCalled()
  })
})
