import { describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { loadScanHistory, loadScanUploads } from '../copy-history'

/** A client whose every query answers the table's rows, whatever the filters. */
const client = (tables: Record<string, unknown[]>) => ({
  from: (table: string) => {
    const q: any = new Proxy({}, {
      get: (_t, prop) => (prop === 'then'
        ? (done: (v: unknown) => void) => done({ data: tables[table] ?? [], error: null, status: 200 })
        : () => q),
    })
    return q
  },
})

const names = client({ profiles: [{ id: 'sender', full_name: 'Sam Sender' }, { id: 'approver', full_name: 'Ana Approver' }, { id: 'editor', full_name: 'Ed Editor' }] })
const write = (over: Record<string, unknown>) => ({
  op: 'update', changed_at: '2026-11-01T02:00:00.000001+00:00', changed_by: null, changed_fields: ['file_path'], file_path: 'e1/t1/a.pdf', updated_by: 'editor', document_type_id: 't1', ...over,
})

describe('loadScanUploads', () => {
  // Failure caught: the approver of a renewal is named (and dated) instead of the person who sent the scan.
  it('names the sender of a renewal, not the approver', async () => {
    const db = client({
      employee_document_records_audit: [write({ updated_by: 'approver' })],
      employee_document_events: [{ created_at: '2026-11-01T02:00:00.000001+00:00', document_type_id: 't1', submission: { submitted_by: 'sender', submitted_at: '2026-10-20T02:00:00+00:00' } }],
    })
    expect((await loadScanUploads(db, names, 'e1')).get('e1/t1/a.pdf')).toEqual({ byName: 'Sam Sender', at: '2026-10-20T02:00:00+00:00' })
  })

  // Failure caught: whoever later edited another field, or re-attached the same file, is named instead of the uploader.
  it('keeps the first write of a path, ignoring later non-file edits and re-attaches', async () => {
    const db = client({
      employee_document_records_audit: [
        write({ op: 'insert', changed_fields: null, updated_by: 'sender' }),
        write({ changed_at: '2026-11-02T02:00:00+00:00', changed_fields: ['remarks'] }),
        write({ changed_at: '2026-11-03T02:00:00+00:00' }),
      ],
    })
    expect((await loadScanUploads(db, names, 'e1')).get('e1/t1/a.pdf')).toEqual({ byName: 'Sam Sender', at: '2026-11-01T02:00:00.000001+00:00' })
  })

  // Failure caught: the two reads run in parallel again, so a renewal approved between them is credited to the approver.
  it('does not start the events read until the audit read has resolved', async () => {
    let release!: (v: unknown) => void
    const held = new Promise((resolve) => { release = resolve })
    const audit: any = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? held.then.bind(held) : () => audit) })
    const asked: string[] = []
    const db = { from: (table: string) => { asked.push(table); return table === 'employee_document_records_audit' ? audit : client({}).from(table) } }
    const loading = loadScanUploads(db, names, 'e1')
    await new Promise((resolve) => setTimeout(resolve))
    expect(asked).not.toContain('employee_document_events')
    release({ data: [], error: null, status: 200 })
    await loading
    expect(asked).toContain('employee_document_events')
  })
})

describe('loadScanHistory uploader', () => {
  const db = client({ doc201_scan_history: [{ id: 1, file_path: 'e1/t1/a.pdf', uploaded_at: null, superseded_at: '2026-11-05T02:00:00+00:00', superseded_by: null, reason: 'replaced' }] })
  const describeDoc = () => ({ key: 'nbi_clearance', label: 'NBI' })

  // Failure caught: the guard's own page (no upload map) shows staff names, or an earlier scan's storage path is sent to the client.
  it('names the uploader only when given the upload map, and never returns the path', async () => {
    const [bare] = await loadScanHistory(db, null, 'e1', describeDoc)
    expect(bare.uploadedByName).toBeNull()
    const [named] = await loadScanHistory(db, null, 'e1', describeDoc, new Map([['e1/t1/a.pdf', { byName: 'Sam Sender', at: '2026-10-20T02:00:00+00:00' }]]))
    expect(named).toMatchObject({ uploadedByName: 'Sam Sender', uploadedAt: '2026-10-20T02:00:00+00:00' })
    expect(JSON.stringify(named)).not.toContain('a.pdf')
  })
})
