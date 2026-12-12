import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { FakeDb } from './fake-digest-db'

vi.mock('server-only', () => ({}))

const buildPdfMock = vi.fn()
vi.mock('../monthly-pdf-build', () => ({ buildMonthlyPdf: (...a: unknown[]) => buildPdfMock(...a) }))

import { ensureAttachmentDecision, readAttachmentDecision, MAX_ATTACHMENT_BYTES } from '../digest-attachment'
import { decodeByteaHex } from '../past-digests'
import { digestSendMonday, isFirstMondayOfMonth } from '../weekly-digest'

// Synthetic data only. Week 30 Nov-6 Dec is emailed on Monday 7 Dec 2026, the first Monday of December: it carries November's PDF.
const WEEK = '2026-11-30'
const NOW = '2026-12-07T00:00:00.000Z'
const ATT = 'deployment_stat_digest_attachments'
const PDF = Buffer.from('%PDF-1.7 synthetic november report')
const okPdf = (buffer: Buffer = PDF) => ({ ok: true as const, buffer, filename: 'deployment-statistics-2026-11.pdf' })

const db = () => new FakeDb({ [ATT]: [] })
const ensure = (d: FakeDb, weekStart = WEEK) => ensureAttachmentDecision(d as never, weekStart, NOW)

beforeEach(() => {
  buildPdfMock.mockReset()
  buildPdfMock.mockResolvedValue(okPdf())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('first-Monday helpers', () => {
  it('isFirstMondayOfMonth: a Monday on day 1-7 only', () => {
    expect(isFirstMondayOfMonth('2026-12-07')).toBe(true)
    expect(isFirstMondayOfMonth('2026-12-14')).toBe(false)
    expect(isFirstMondayOfMonth('2026-12-01')).toBe(false) // a Tuesday
  })
  it('digestSendMonday is the week start plus seven days', () => {
    expect(digestSendMonday('2026-11-30')).toBe('2026-12-07')
  })
})

describe('ensureAttachmentDecision', () => {
  it('is null (and touches nothing) when the send Monday is not a first Monday', async () => {
    const d = db()
    expect(await ensure(d, '2026-11-09')).toBeNull() // emailed 16 Nov
    expect(d.log).toEqual([])
    expect(buildPdfMock).not.toHaveBeenCalled()
  })

  it('renders the month before the send Monday once, stores the outcome and returns it', async () => {
    const d = db()
    const r = await ensure(d)
    expect(r).toEqual({
      status: 'attached', month: '2026-11', filename: 'deployment-statistics-2026-11.pdf',
      contentBase64: PDF.toString('base64'), sha256: createHash('sha256').update(PDF).digest('hex'),
    })
    expect(buildPdfMock).toHaveBeenCalledTimes(1)
    expect(buildPdfMock).toHaveBeenCalledWith({ sb: d, month: '2026-11', dept: null, today: '2026-12-07', nowIso: NOW })
    const rows = d.rows(ATT)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ week_start: WEEK, month: '2026-11', status: 'attached', filename: 'deployment-statistics-2026-11.pdf' })
    // bytea travels through PostgREST as `\x<hex>`; the shared decoder reads it back to the same bytes.
    expect(rows[0].pdf).toBe(`\\x${PDF.toString('hex')}`)
    expect(decodeByteaHex(rows[0].pdf)?.equals(PDF)).toBe(true)
  })

  it('a send-now on the Wednesday before the cron creates the decision for the send Monday; the cron then reuses it', async () => {
    const d = db()
    const first = await ensureAttachmentDecision(d as never, WEEK, '2026-12-02T03:00:00.000Z')
    expect(first).toMatchObject({ status: 'attached', month: '2026-11' })
    expect(buildPdfMock).toHaveBeenCalledWith(expect.objectContaining({ today: '2026-12-07', month: '2026-11' }))
    buildPdfMock.mockClear()
    expect(await ensure(d)).toEqual(first)
    expect(buildPdfMock).not.toHaveBeenCalled()
  })

  it('January: the report month crosses the year', async () => {
    const d = db()
    const r = await ensure(d, '2026-12-28') // emailed Monday 4 Jan 2027
    expect(r).toMatchObject({ month: '2026-12' })
    expect(buildPdfMock).toHaveBeenCalledWith(expect.objectContaining({ month: '2026-12', today: '2027-01-04' }))
  })

  it('a second call reuses the stored row: render not called, one insert in total', async () => {
    const d = db()
    const first = await ensure(d)
    buildPdfMock.mockClear()
    expect(await ensure(d)).toEqual(first)
    expect(buildPdfMock).not.toHaveBeenCalled()
    expect(d.log.filter((l) => l.table === ATT && l.op === 'upsert')).toHaveLength(1)
  })

  it('a render that throws is stored as failed/render', async () => {
    const d = db()
    buildPdfMock.mockRejectedValue(new Error('react-pdf blew up'))
    expect(await ensure(d)).toEqual({ status: 'failed', month: '2026-11', reason: 'render' })
    expect(d.rows(ATT)[0]).toMatchObject({ week_start: WEEK, status: 'failed', failure_reason: 'render', pdf: null, filename: null, sha256: null })
    // constant message only (h14): the thrown text is never logged
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('react-pdf')
  })

  it('a refused month (builder returns an error) is also failed/render', async () => {
    const d = db()
    buildPdfMock.mockResolvedValue({ error: 'invalid_month' })
    expect(await ensure(d)).toEqual({ status: 'failed', month: '2026-11', reason: 'render' })
  })

  it('failure at 08:00 then 12:00 with a working renderer: render NOT called again, still failed', async () => {
    const d = db()
    buildPdfMock.mockRejectedValueOnce(new Error('boom'))
    const first = await ensure(d)
    buildPdfMock.mockClear()
    buildPdfMock.mockResolvedValue(okPdf())
    expect(await ensureAttachmentDecision(d as never, WEEK, '2026-12-07T04:00:00.000Z')).toEqual(first)
    expect(buildPdfMock).not.toHaveBeenCalled()
    expect(d.rows(ATT)).toHaveLength(1)
  })

  it('overlapping builders: the second insert loses and both return the first stored decision', async () => {
    const d = db()
    const other = Buffer.from('%PDF other builder')
    const realFrom = d.from.bind(d)
    let raced = false
    d.from = (table: string) => {
      const q = realFrom(table)
      if (table === ATT && !raced) {
        const orig = q.upsert.bind(q)
        q.upsert = (p, o) => {
          raced = true
          // the other builder's row lands between our read and our insert
          d.rows(ATT).push({
            week_start: WEEK, month: '2026-11', status: 'attached', failure_reason: null, filename: 'deployment-statistics-2026-11.pdf',
            pdf: `\\x${other.toString('hex')}`, sha256: createHash('sha256').update(other).digest('hex'),
          })
          return orig(p, o)
        }
      }
      return q
    }
    const a = await ensure(d)
    const b = await ensure(d)
    expect(a).toMatchObject({ status: 'attached', contentBase64: other.toString('base64') })
    expect(b).toEqual(a)
    expect(d.rows(ATT)).toHaveLength(1)
  })

  it('3 145 728 bytes is attached; one more is stored as failed/too_large', async () => {
    const at = db()
    buildPdfMock.mockResolvedValue(okPdf(Buffer.alloc(MAX_ATTACHMENT_BYTES, 1)))
    expect(MAX_ATTACHMENT_BYTES).toBe(3_145_728)
    expect(await ensure(at)).toMatchObject({ status: 'attached' })

    const over = db()
    buildPdfMock.mockResolvedValue(okPdf(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 1)))
    expect(await ensure(over)).toEqual({ status: 'failed', month: '2026-11', reason: 'too_large' })
    expect(over.rows(ATT)[0]).toMatchObject({ status: 'failed', failure_reason: 'too_large', pdf: null })
  })

  it('a read error freezes nothing: { error: read }, no render, no insert', async () => {
    const d = db()
    d.failNext(ATT, 'select', { code: 'XX000', message: 'boom' })
    expect(await ensure(d)).toEqual({ error: 'read' })
    expect(buildPdfMock).not.toHaveBeenCalled()
    expect(d.rows(ATT)).toHaveLength(0)
  })

  it('a missing table is schema_missing on the read and on the insert (both codes), never a read error', async () => {
    for (const code of ['PGRST205', '42P01']) {
      const onRead = db()
      onRead.failNext(ATT, 'select', { code, message: 'no table' })
      expect(await ensure(onRead), code).toEqual({ skipped: 'schema_missing' })

      const onInsert = db()
      onInsert.failNext(ATT, 'upsert', { code, message: 'no table' })
      expect(await ensure(onInsert), code).toEqual({ skipped: 'schema_missing' })
    }
  })

  it('an insert error other than a missing table is a read error; a stored row that cannot be decoded is too', async () => {
    const d = db()
    d.failNext(ATT, 'upsert', { code: 'XX000', message: 'boom' })
    expect(await ensure(d)).toEqual({ error: 'read' })

    buildPdfMock.mockClear()
    const bad = new FakeDb({ [ATT]: [{ week_start: WEEK, month: '2026-11', status: 'attached', filename: 'f.pdf', pdf: 'not-hex', sha256: 'x', failure_reason: null }] })
    expect(await ensure(bad)).toEqual({ error: 'read' })
    expect(buildPdfMock).not.toHaveBeenCalled()
  })

  it('the re-read after the insert failing is a read error (the stored row is the decision)', async () => {
    const d = db()
    let selects = 0
    const realFrom = d.from.bind(d)
    d.from = (table: string) => {
      if (table === ATT && ++selects === 3) d.failNext(ATT, 'select', { code: 'XX000', message: 'boom' }) // 1 = read, 2 = insert, 3 = re-read
      return realFrom(table)
    }
    expect(await ensure(d)).toEqual({ error: 'read' })
  })
})

describe('readAttachmentDecision', () => {
  it('reads the stored decision without ever rendering; absent is null; not a first Monday is null', async () => {
    const d = db()
    expect(await readAttachmentDecision(d as never, WEEK)).toBeNull()
    const made = await ensure(d)
    buildPdfMock.mockClear()
    expect(await readAttachmentDecision(d as never, WEEK)).toEqual(made)
    expect(buildPdfMock).not.toHaveBeenCalled()
  })
  it('errors and a missing table are reported, not thrown', async () => {
    const d = db()
    d.failNext(ATT, 'select', { code: 'XX000', message: 'boom' })
    expect(await readAttachmentDecision(d as never, WEEK)).toEqual({ error: 'read' })
    d.failNext(ATT, 'select', { code: 'PGRST205', message: 'no table' })
    expect(await readAttachmentDecision(d as never, WEEK)).toEqual({ skipped: 'schema_missing' })
  })
})
