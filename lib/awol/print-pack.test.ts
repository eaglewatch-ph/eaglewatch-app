// lib/awol/print-pack.test.ts
import { describe, it, expect, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import {
  buildPackManifest,
  mergePdfBuffers,
  type PackNoticeInput,
  type PackRiderInput,
  type PackEmployee,
} from '@/lib/awol/print-pack'
import { buildAddress } from '@/lib/awol/address-complete'
import { loadPackInputs } from '@/lib/awol/pack-queries'

// For loadPackInputs only: the fake applies the filters it is given to the rows.
type Row = Record<string, unknown>

const tables = vi.hoisted(() => ({
  awol_notices: [
    { id: 'recorded', sequence: 1, awol_batch_id: 'b1', approved_at: '2026-10-05T01:00:00.000Z' },
    { id: 'refused', sequence: 2, awol_batch_id: 'b1', approved_at: null },
  ],
  awol_notice_remails: [
    { id: 'mailed', notice_id: 'x', batch_id: 'b1', remailed_at: '2026-10-05' },
    { id: 'not-mailed', notice_id: 'y', batch_id: 'b1', remailed_at: null },
  ],
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: keyof typeof tables) => {
      let rows: Row[] = tables[table]
      const q = {
        select: () => q,
        eq: (col: string, v: unknown) => { rows = rows.filter((r) => r[col] === v); return q },
        not: (col: string, op: string, v: unknown) => {
          if (op !== 'is' || v !== null) throw new Error('fake database: unsupported filter')
          rows = rows.filter((r) => r[col] != null)
          return q
        },
        then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok, bad),
      }
      return q
    },
  }),
}))

const emp = (name: string, over: Partial<PackEmployee> = {}): PackEmployee => ({
  full_name: name,
  address_street: '12 Sampaguita St',
  address_barangay: 'Bgy Malinis',
  address_city: 'Quezon City',
  address_postal_code: '1100',
  ...over,
})

const notice = (over: Partial<PackNoticeInput>): PackNoticeInput => ({
  id: 'n-1',
  sequence: 1,
  registry_receipt_no: null,
  pdf_path: 'batch/case/1.pdf',
  address_snapshot: 'Snapshot Addr, QC',
  employee: emp('Cruz, Juan D.'),
  ...over,
})

const rider = (over: Partial<PackRiderInput>): PackRiderInput => ({
  id: 'r-1',
  notice_id: 'n-9',
  sequence: 2,
  registry_receipt_no: null,
  pdf_path: 'batch/case/2-r.pdf',
  address_snapshot: 'Rider Snapshot Addr, Makati',
  employee: emp('Reyes, Pedro S.'),
  ...over,
})

describe('buildPackManifest', () => {
  it('orders notices by sequence, then name, then id; riders after notices by id', () => {
    const rows = buildPackManifest(
      [
        notice({ id: 'n-c', sequence: 2, employee: emp('Aquino, Ana') }),
        notice({ id: 'n-b', sequence: 1, employee: emp('Rodel, Ben') }),
        notice({ id: 'n-a', sequence: 1, employee: emp('Cruz, Al') }),
      ],
      [rider({ id: 'r-b' }), rider({ id: 'r-a' })],
    )
    expect(rows.map((r) => r.id)).toEqual(['n-a', 'n-b', 'n-c', 'r-a', 'r-b'])
    expect(rows.map((r) => r.kind)).toEqual(['notice', 'notice', 'notice', 'remail', 'remail'])
  })

  it('prefers address_snapshot over live columns', () => {
    const [row] = buildPackManifest([notice({ address_snapshot: 'THE SNAPSHOT' })], [])
    expect(row.address).toBe('THE SNAPSHOT')
  })

  it('falls back to the live address join when snapshot is blank', () => {
    const e = emp('Cruz, Juan D.')
    const [row] = buildPackManifest([notice({ address_snapshot: '  ' })], [])
    expect(row.address).toBe(buildAddress(e))
    expect(row.address).toContain('Quezon City')
  })

  it('renders an em-dash when snapshot is blank and there is no live data', () => {
    const [row] = buildPackManifest(
      [notice({ address_snapshot: null, employee: null })],
      [],
    )
    expect(row.address).toBe('—')
    expect(row.name).toBe('—')
  })

  it('rider rows use the rider sidecar snapshot (corrected address), not the notice one', () => {
    const [, riderRow] = buildPackManifest(
      [notice({})],
      [rider({ address_snapshot: 'CORRECTED ADDR' })],
    )
    expect(riderRow.address).toBe('CORRECTED ADDR')
  })

  it('registry receipt: real value passes through; placeholders otherwise', () => {
    const rows = buildPackManifest(
      [notice({ registry_receipt_no: 'RR 123' }), notice({ id: 'n-2', sequence: 3 })],
      [rider({ sequence: 2 })],
    )
    expect(rows[0].registryReceipt).toBe('RR 123')
    expect(rows[1].registryReceipt).toBe('Notice #3')
    expect(rows[2].registryReceipt).toBe('Notice #2 (re-mail)')
  })
})

describe('mergePdfBuffers', () => {
  async function makePdf(pageWidths: number[]): Promise<Uint8Array> {
    const doc = await PDFDocument.create()
    for (const w of pageWidths) doc.addPage([w, 400])
    return await doc.save()
  }

  it('concatenates sources preserving page count and order', async () => {
    const a = await makePdf([100])
    const b = await makePdf([200, 200])
    const c = await makePdf([300])
    const merged = await mergePdfBuffers([a, b, c])
    const doc = await PDFDocument.load(merged)
    expect(doc.getPageCount()).toBe(4)
    expect(doc.getPage(0).getWidth()).toBe(100)
    expect(doc.getPage(1).getWidth()).toBe(200)
    expect(doc.getPage(2).getWidth()).toBe(200)
    expect(doc.getPage(3).getWidth()).toBe(300)
  })
})

// Public issue #475: a letter the system refused (never recorded) can stay attached to its batch when the detach fails. It must not reach
// the transmittal, the envelope sheet or the print pack.
describe('loadPackInputs', () => {
  it('lists only recorded notices and re-mailed riders', async () => {
    const { notices, riders } = await loadPackInputs('b1')
    expect(notices.map((n) => n.id)).toEqual(['recorded'])
    expect(riders.map((r) => r.id)).toEqual(['mailed'])
  })
})
