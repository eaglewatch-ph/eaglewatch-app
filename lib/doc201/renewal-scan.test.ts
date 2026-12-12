import { describe, expect, it, vi } from 'vitest'
import { probeRenewalScans, renewalScanNoneWhy, resolveRenewalScans, RENEWAL_SCAN_NONE_WHY_DEFAULT, RENEWAL_SCAN_NONE_WHY_IMPORT, RENEWAL_SCAN_NONE_WHY_LESC, type RenewalScanEvent } from './renewal-scan'

// A tiny in-memory Supabase: select().in().is().eq() filter fixture rows, .order().range() page them (fetchAllRows); `fail` makes a table
// answer with an error; `failLater` only fails the pages after the first; `calls` records every .in(); `pages` every .range() by table.
type Tables = Record<string, Record<string, unknown>[]>
function fakeDb(tables: Tables, opts: { fail?: string[]; throwOn?: string[]; failLater?: string[] } = {}) {
  const calls: { table: string; col: string; n: number }[] = []
  const pages: { table: string; from: number }[] = []
  return {
    calls,
    pages,
    from: (table: string) => {
      let rows = tables[table] ?? []
      let from = 0
      let to = Infinity
      const q: any = {
        select: () => q,
        in: (col: string, vals: unknown[]) => {
          calls.push({ table, col, n: vals.length })
          // 'new_row->>generation' reads a JSON field the way PostgREST does (text)
          const val = (r: Record<string, any>) => { const [c, k] = col.split('->>'); return k ? (r[c]?.[k] ?? null) : r[c] }
          rows = rows.filter((r) => vals.includes(val(r))); return q
        },
        is: (col: string, v: null) => { rows = rows.filter((r) => (r[col] ?? null) === v); return q },
        or: () => q,
        eq: (col: string, v: unknown) => { rows = rows.filter((r) => r[col] === v); return q },
        order: () => q, // the fixtures are already in id order
        range: (a: number, b: number) => { from = a; to = b; pages.push({ table, from: a }); return q },
        then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
          if (opts.throwOn?.includes(table)) return Promise.reject(new Error('network')).then(res, rej)
          const bad = opts.fail?.includes(table) || (opts.failLater?.includes(table) && from > 0)
          return Promise.resolve(bad ? { data: null, error: { message: 'boom' } } : { data: rows.slice(from, to + 1), error: null }).then(res, rej)
        },
      }
      return q
    },
  }
}

const E1 = '11111111-1111-4111-8111-111111111111'
const T_NBI = 'type-nbi'
const T_LESC = 'type-lesc'
const ev = (id: string, over: Partial<RenewalScanEvent> = {}): RenewalScanEvent => ({
  id, employeeId: E1, documentTypeId: T_NBI, docKey: 'nbi_clearance', newExpiry: '2029-01-01', submissionId: null, ...over,
})
const rec = (over: Record<string, unknown> = {}) => ({
  id: 'R1', employee_id: E1, document_type_id: T_NBI, expiry_date: '2029-01-01', file_path: `${E1}/nbi/new.pdf`, file_name: 'new.pdf', mime_type: 'application/pdf',
  generation: 'g2', file_generation: 'g2', file_license_generation: null, ...over,
})
const hist = (id: number, over: Record<string, unknown> = {}) => ({
  id, employee_id: E1, document_type_id: T_NBI, doc_key: 'nbi_clearance', for_expiry: '2027-01-01', file_path: `${E1}/nbi/old-${id}.pdf`,
  file_name: `old-${id}.pdf`, mime_type: 'application/pdf', superseded_at: '2028-01-01T00:00:00Z', purge_state: null,
  record_id: 'R1', file_generation: `g-${id}`, ...over,
})
// The audit row that WROTE `h`'s file: the record's INSERT with that file, or an UPDATE whose changed fields include file_path. Its new_row
// carries the expiry the record had when the scan was filed (default: the history row's own for_expiry). `rest` overrides any part.
const wrote = (h: Record<string, any>, expiry: string | null = h.for_expiry, rest: Record<string, unknown> = {}) => ({
  document_record_id: h.record_id, op: 'insert', changed_at: '2026-01-01T00:00:00+00:00', changed_fields: null, old_row: null,
  new_row: { file_path: h.file_path, document_type_id: h.document_type_id ?? T_NBI, expiry_date: expiry, generation: 'g-x', file_generation: 'g-x', file_license_generation: null }, ...rest,
})
// A later change that did NOT write the file (an expiry-only edit): same file_path in the row, file_path not in the changed fields.
const edited = (h: Record<string, any>, expiry: string, rest: Record<string, unknown> = {}) => ({
  document_record_id: h.record_id, op: 'update', changed_at: '2026-06-01T00:00:00+00:00', changed_fields: ['expiry_date', 'generation'],
  old_row: { file_path: h.file_path }, new_row: { file_path: h.file_path, expiry_date: expiry }, ...rest,
})

describe('resolveRenewalScans', () => {
  it('two renewals of the same document each resolve their OWN file (current record vs the scan history)', async () => {
    const db = fakeDb({ employee_document_records: [rec()], doc201_scan_history: [hist(5)], employee_document_records_audit: [wrote(hist(5))] })
    const r = await resolveRenewalScans(db, [ev('A', { newExpiry: '2027-01-01' }), ev('B', { newExpiry: '2029-01-01' })])
    expect(r.get('A')).toEqual({ state: 'found', file: { filePath: `${E1}/nbi/old-5.pdf`, fileName: 'old-5.pdf', mimeType: 'application/pdf', from: 'history' } })
    expect(r.get('B')).toEqual({ state: 'found', file: { filePath: `${E1}/nbi/new.pdf`, fileName: 'new.pdf', mimeType: 'application/pdf', from: 'record' } })
  })

  it('an import renewal over a record whose file is an OLD generation (or unverified) does NOT offer that file', async () => {
    for (const file_generation of ['g1', null]) {
      const db = fakeDb({ employee_document_records: [rec({ file_generation })] })
      const r = await resolveRenewalScans(db, [ev('A')])
      expect(r.get('A')).toEqual({ state: 'none' })
    }
  })

  it('a record that carries another expiry or no file does not qualify either', async () => {
    const db = fakeDb({ employee_document_records: [rec({ expiry_date: '2030-01-01' }), rec({ document_type_id: 'other', file_path: null })] })
    expect((await resolveRenewalScans(db, [ev('A')])).get('A')).toEqual({ state: 'none' })
  })

  it('history hit: the newest NON-purged row for exactly this expiry wins', async () => {
    const rows = [
      // the newest archived row has the LOWER id (a backfilled row can carry a higher id and an older superseded_at): archive time decides, not id
      hist(1, { superseded_at: '2028-02-01T00:00:00Z' }),
      hist(2, { superseded_at: '2027-06-01T00:00:00Z' }),
      hist(3, { superseded_at: '2028-03-01T00:00:00Z', purge_state: 'purged' }),
      hist(4, { superseded_at: '2028-04-01T00:00:00Z', for_expiry: '2028-01-01' }),
    ]
    const db = fakeDb({
      employee_document_records: [rec({ expiry_date: '2031-01-01' })],
      doc201_scan_history: rows,
      employee_document_records_audit: rows.map((h) => wrote(h)),
    })
    const r = await resolveRenewalScans(db, [ev('A', { newExpiry: '2027-01-01' })])
    expect(r.get('A')).toMatchObject({ state: 'found', file: { filePath: `${E1}/nbi/old-1.pdf`, from: 'history' } })
  })

  // R1-B1 / R2-F1 / R2-F2: the expiry a history scan was filed for is PROVEN from the audit row that wrote its file (insert, or an update
  // whose changed fields include file_path), never read from for_expiry (the archive-time expiry) or a generation stamp.
  describe('history provenance (R1-B1, R2-F1, R2-F2)', () => {
    const e1 = ev('A', { newExpiry: '2027-01-01' })
    const e2 = ev('B', { newExpiry: '2028-01-01' })
    // scan A filed while the record had expiry 2027; the expiry was bumped to 2028 with NO upload; then scan B replaced it: A is archived as for_expiry 2028.
    const stale = hist(7, { for_expiry: '2028-01-01', file_generation: 'gA' })
    const trail = [wrote(stale, '2027-01-01'), edited(stale, '2028-01-01')]
    const base = { employee_document_records: [rec({ expiry_date: '2031-01-01' })] }
    const run = async (rows: Record<string, unknown>[], audit: Record<string, unknown>[], events: RenewalScanEvent[], opts: Parameters<typeof fakeDb>[1] = {}) =>
      resolveRenewalScans(fakeDb({ ...base, doc201_scan_history: rows, employee_document_records_audit: audit }, opts), events)

    it('R1-B1: an expiry bump without an upload does not make the scan belong to the new expiry', async () => {
      expect((await run([stale], trail, [e2])).get('B')).toEqual({ state: 'none' })
    })

    it('R2-F1: the scan archived as for_expiry E2 IS returned for the E1 renewal it was filed for', async () => {
      expect((await run([stale], trail, [e1])).get('A')).toMatchObject({ state: 'found', file: { filePath: stale.file_path, from: 'history' } })
    })

    it('R2-F2: a backfill row (NULL file_generation, no stamp) is proven by the audit row that wrote its file', async () => {
      const bf = hist(9, { reason: 'backfill', file_generation: null, for_expiry: '2027-01-01' })
      expect((await run([bf], [wrote(bf, '2027-01-01')], [e1])).get('A')).toMatchObject({ state: 'found', file: { from: 'history' } })
      // and the expiry the file was filed for decides, not the archive-time for_expiry
      const bf2 = hist(10, { reason: 'backfill', file_generation: null, for_expiry: '2028-01-01' })
      expect((await run([bf2], [wrote(bf2, '2027-01-01'), edited(bf2, '2028-01-01')], [e2])).get('B')).toEqual({ state: 'none' })
    })

    it('an UPDATE whose changed fields include file_path proves it too (a replacement upload at that expiry)', async () => {
      const upd = wrote(stale, '2027-01-01', { op: 'update', changed_fields: ['file_path', 'file_name'], old_row: { file_path: 'x' } })
      expect((await run([stale], [upd], [e1])).get('A')).toMatchObject({ state: 'found' })
    })

    it('unproven = none: no record id, no audit row, an update that did not write the file, another file or another record', async () => {
      expect((await run([{ ...stale, record_id: null }], trail, [e1])).get('A')).toEqual({ state: 'none' })
      expect((await run([stale], [], [e1])).get('A')).toEqual({ state: 'none' })
      expect((await run([stale], [edited(stale, '2027-01-01')], [e1])).get('A')).toEqual({ state: 'none' })
      expect((await run([stale], [wrote(stale, '2027-01-01', { new_row: { file_path: 'other.pdf', expiry_date: '2027-01-01' } })], [e1])).get('A')).toEqual({ state: 'none' })
      expect((await run([stale], trail.map((t) => ({ ...t, document_record_id: 'R2' })), [e1])).get('A')).toEqual({ state: 'none' })
    })

    // R3-F1: a record can be re-typed without a new file; the scan was then filed as ANOTHER type (the SQL calls a type difference "not the
    // current version"), so the audit row that wrote it must carry the history row's own type id.
    it('R3-F1: a scan filed as another type (the record was re-typed afterwards) is not offered for this type\'s renewal', async () => {
      const wrongType = wrote(stale, '2027-01-01', { new_row: { file_path: stale.file_path, document_type_id: 'type-x', expiry_date: '2027-01-01' } })
      expect((await run([stale], [wrongType], [e1])).get('A')).toEqual({ state: 'none' })
      expect((await run([stale], [wrote(stale, '2027-01-01')], [e1])).get('A')).toMatchObject({ state: 'found' })
      // one write at another type among the writes of the file is ambiguous = unproven
      expect((await run([stale], [wrote(stale, '2027-01-01'), { ...wrongType, op: 'update', changed_fields: ['file_path'] }], [e1])).get('A')).toEqual({ state: 'none' })
    })

    it('a file written twice at different expiries is ambiguous = none', async () => {
      const again = wrote(stale, '2029-01-01', { op: 'update', changed_fields: ['file_path'] })
      expect((await run([stale], [wrote(stale, '2027-01-01'), again], [e1])).get('A')).toEqual({ state: 'none' })
    })

    it('a failed audit read is "error", never "none" (and never a found file)', async () => {
      expect((await run([stale], trail, [e1], { fail: ['employee_document_records_audit'] })).get('A')).toEqual({ state: 'error' })
    })

    it('an unproven history row does not hide the submission upload behind it', async () => {
      const sub = { id: 'S1', employee_id: E1, file_path: `renewals/${E1}/up.png`, file_name: 'up.png', mime_type: 'image/png' }
      const db = fakeDb({ ...base, doc201_scan_history: [stale], employee_document_records_audit: trail, doc201_renewal_submissions: [sub] })
      expect((await resolveRenewalScans(db, [ev('B', { newExpiry: '2028-01-01', submissionId: 'S1' })])).get('B')).toMatchObject({ file: { from: 'submission' } })
    })

    it('reads the audit in ONE batched query per page (not one per row)', async () => {
      const rows = Array.from({ length: 10 }, (_, i) => hist(i + 20, { file_generation: null, for_expiry: '2027-01-01' }))
      const db = fakeDb({ ...base, doc201_scan_history: rows, employee_document_records_audit: rows.map((h) => wrote(h)) })
      await resolveRenewalScans(db, [e1])
      expect(db.calls.filter((c) => c.table === 'employee_document_records_audit' && c.col === 'document_record_id')).toHaveLength(1)
    })
  })

  // R3-F2: the record's CURRENT file is proven by the same audit rule as a history row; when it was filed for the event's expiry it is the
  // newest scan for that expiry and beats the (older, replaced) history rows, even though the record's expiry has since moved on.
  describe('current file proven by the audit (R3-F2)', () => {
    const e1 = ev('A', { newExpiry: '2027-01-01' })
    const f1a = hist(1, { for_expiry: '2027-01-01' })
    // record R1: scan F1a filed at E1, replaced by F1b at the same E1 (F1a archived), then the expiry moved to E2 with NO upload.
    const f1bPath = `${E1}/nbi/f1b.pdf`
    const f1b = { record_id: 'R1', file_path: f1bPath, document_type_id: T_NBI, for_expiry: '2027-01-01' }
    const current = rec({ expiry_date: '2028-01-01', file_path: f1bPath, file_name: 'f1b.pdf', generation: 'g3', file_generation: 'g2' })
    const trail = [wrote(f1a), wrote(f1b, '2027-01-01', { op: 'update', changed_fields: ['file_path'] }), edited(f1b, '2028-01-01')]
    const run = (records: Record<string, unknown>[], audit: Record<string, unknown>[], opts: Parameters<typeof fakeDb>[1] = {}) =>
      resolveRenewalScans(fakeDb({ employee_document_records: records, doc201_scan_history: [f1a], employee_document_records_audit: audit }, opts), [e1])

    it('F1a / F1b at the same expiry, then the expiry moves without an upload: the E1 renewal gets F1b (the current file), not F1a', async () => {
      expect((await run([current], trail)).get('A')).toEqual({ state: 'found', file: { filePath: f1bPath, fileName: 'f1b.pdf', mimeType: 'application/pdf', from: 'record' } })
    })

    it('a current file whose writing row proves a different expiry is not used for E1 (the history scan is)', async () => {
      const filedLater = [wrote(f1a), wrote(f1b, '2028-01-01', { op: 'update', changed_fields: ['file_path'] })]
      expect((await run([current], filedLater)).get('A')).toMatchObject({ state: 'found', file: { filePath: f1a.file_path, from: 'history' } })
    })

    it('an unproven current file (no writing row), or one written at another type, is not used', async () => {
      expect((await run([current], [wrote(f1a)])).get('A')).toMatchObject({ file: { from: 'history' } })
      const retyped = [wrote(f1a), wrote(f1b, '2027-01-01', { new_row: { file_path: f1bPath, document_type_id: 'type-x', expiry_date: '2027-01-01' } })]
      expect((await run([current], retyped)).get('A')).toMatchObject({ file: { from: 'history' } })
    })

    it('a failed audit read is "error" (the current file could not be judged), never the older scan', async () => {
      expect((await run([current], trail, { fail: ['employee_document_records_audit'] })).get('A')).toEqual({ state: 'error' })
    })

    it('a current file outside the guard\'s folder is never used', async () => {
      const out = rec({ expiry_date: '2028-01-01', file_path: 'elsewhere/f1b.pdf', generation: 'g3', file_generation: 'g2' })
      expect((await run([out], [wrote(f1a), wrote({ ...f1b, file_path: 'elsewhere/f1b.pdf' })])).get('A')).toMatchObject({ file: { from: 'history' } })
    })

    it('reads the audit in ONE batched query (history candidates and current files together)', async () => {
      const db = fakeDb({ employee_document_records: [current], doc201_scan_history: [f1a], employee_document_records_audit: trail })
      await resolveRenewalScans(db, [e1])
      expect(db.calls.filter((c) => c.table === 'employee_document_records_audit' && c.col === 'document_record_id')).toHaveLength(1)
    })

    it('several history rows proven for the same expiry: the newest archived wins (superseded_at, then id)', async () => {
      // the newer-archived row has the LOWER id (a backfilled row can carry a higher id and an older superseded_at), so an id-only sort fails this
      const older = hist(3, { for_expiry: '2027-01-01', superseded_at: '2027-05-01T00:00:00Z' })
      const newer = hist(2, { for_expiry: '2027-01-01', superseded_at: '2027-06-01T00:00:00Z' })
      const db = fakeDb({ employee_document_records: [], doc201_scan_history: [newer, older], employee_document_records_audit: [wrote(older), wrote(newer)] })
      expect((await resolveRenewalScans(db, [e1])).get('A')).toMatchObject({ file: { filePath: newer.file_path } })
    })

    it('rows archived at the identical instant: the higher id wins', async () => {
      const lo = hist(2, { for_expiry: '2027-01-01', superseded_at: '2027-06-01T00:00:00Z' })
      const hi = hist(3, { for_expiry: '2027-01-01', superseded_at: '2027-06-01T00:00:00Z' })
      for (const rows of [[lo, hi], [hi, lo]]) {
        const db = fakeDb({ employee_document_records: [], doc201_scan_history: rows, employee_document_records_audit: [wrote(lo), wrote(hi)] })
        expect((await resolveRenewalScans(db, [e1])).get('A')).toMatchObject({ file: { filePath: hi.file_path } })
      }
    })

    it('Security License: a current file with no proof row is not offered through the audit, whatever its writing row stamped', async () => {
      const lrec = rec({ document_type_id: T_LESC, expiry_date: '2031-01-01', file_path: f1bPath, generation: 'g3', file_generation: 'g2', file_license_generation: 'L1' })
      const db = fakeDb({ employee_document_records: [lrec], employees: [{ id: E1, license_expiry_date: '2031-01-01', license_generation: 'L9' }],
        employee_document_records_audit: [wrote({ ...f1b, document_type_id: T_LESC }, '2027-01-01', { new_row: { file_path: f1bPath, document_type_id: T_LESC, expiry_date: '2027-01-01', file_license_generation: 'L1' } })],
        doc201_license_scan_proofs: [] })
      const lesc = ev('L', { documentTypeId: T_LESC, docKey: 'lesc', newExpiry: '2027-01-01' })
      expect((await resolveRenewalScans(db, [lesc])).get('L')).toEqual({ state: 'none' })
    })
  })

  // R1-F1: the type is the document_type_id; doc_key is only for a history row that lost its type id.
  describe('history type match (R1-F1)', () => {
    const base = { employee_document_records: [] as Record<string, unknown>[] }
    it('another document type with the same doc_key is not matched when the row carries a type id', async () => {
      const row = hist(1, { document_type_id: 'type-other' })
      const db = fakeDb({ ...base, doc201_scan_history: [row], employee_document_records_audit: [wrote(row)] })
      expect((await resolveRenewalScans(db, [ev('A', { newExpiry: '2027-01-01' })])).get('A')).toEqual({ state: 'none' })
    })

    it('a row without a type id matches on doc_key', async () => {
      const row = hist(1, { document_type_id: null })
      const db = fakeDb({ ...base, doc201_scan_history: [row], employee_document_records_audit: [wrote(row)] })
      expect((await resolveRenewalScans(db, [ev('A', { newExpiry: '2027-01-01' })])).get('A')).toMatchObject({ state: 'found', file: { from: 'history' } })
      const wrongKey = hist(2, { document_type_id: null, doc_key: 'psa_birth_certificate' })
      const db2 = fakeDb({ ...base, doc201_scan_history: [wrongKey], employee_document_records_audit: [wrote(wrongKey)] })
      expect((await resolveRenewalScans(db2, [ev('A', { newExpiry: '2027-01-01' })])).get('A')).toEqual({ state: 'none' })
    })

    it('Security License history with no proof row is not offered, keyed or type-less (the audit row that wrote it is no proof)', async () => {
      for (const row of [hist(1, { document_type_id: null, doc_key: 'security_license' }), hist(2, { document_type_id: T_LESC, doc_key: 'security_license' })]) {
        const db = fakeDb({ ...base, employees: [{ id: E1, license_expiry_date: '2031-01-01', license_generation: 'L9' }], doc201_scan_history: [row], employee_document_records_audit: [wrote(row)],
          doc201_license_scan_proofs: [] })
        expect((await resolveRenewalScans(db, [ev('L', { documentTypeId: T_LESC, docKey: 'lesc', newExpiry: '2027-01-01' })])).get('L')).toEqual({ state: 'none' })
      }
    })
  })
  // #1833 / R2-B1 / R2-B2: a Security License scan is proven ONLY by a row in doc201_license_scan_proofs, written by the validated writers.
  // Nothing is inferred from the audit diff, the ledger or the stamps.
  describe('Security License scans (proof table, R2-B1 / R2-B2)', () => {
    const lesc = (id: string, newExpiry: string, over: Partial<RenewalScanEvent> = {}) => ev(id, { documentTypeId: T_LESC, docKey: 'lesc', newExpiry, ...over })
    const emps = [{ id: E1, license_expiry_date: '2031-01-01', license_generation: 'L9' }]
    const row = hist(8, { document_type_id: T_LESC, doc_key: 'security_license', record_id: 'RL', for_expiry: '2031-01-01' })
    let n = 0
    const proof = (file: { record_id: string | null; file_path: string }, expiry: string, over: Record<string, unknown> = {}) =>
      ({ id: ++n, record_id: file.record_id, employee_id: E1, file_path: file.file_path, license_generation: 'L1', license_expiry: expiry, writer: 'apply_renewal', ...over })
    const run = (proofs: Record<string, unknown>[], events: RenewalScanEvent[], extra: Tables = {}, opts: Parameters<typeof fakeDb>[1] = {}) =>
      resolveRenewalScans(fakeDb({ employee_document_records: [], employees: emps, doc201_scan_history: [row], doc201_license_scan_proofs: proofs, ...extra }, opts), events)
    const found = { state: 'found', file: { filePath: row.file_path, from: 'history' } }
    const cur = (path: string, over: Record<string, unknown> = {}) =>
      rec({ id: 'RL', document_type_id: T_LESC, expiry_date: '2027-01-01', file_path: path, file_name: 'r.pdf', file_license_generation: 'L1', ...over })

    it('an archived scan with a proof row for the renewal\'s expiry is offered', async () => {
      expect((await run([proof(row, '2027-01-01')], [lesc('A', '2027-01-01')])).get('A')).toMatchObject(found)
    })

    it('no proof row = unproven, even when the audit trail, the ledger and the stamps all line up (nothing is inferred)', async () => {
      const lw = { document_record_id: 'RL', op: 'insert', changed_at: '2026-01-01T00:00:00+00:00', changed_fields: null, old_row: null,
        new_row: { file_path: row.file_path, document_type_id: T_LESC, expiry_date: '2027-01-01', file_license_generation: 'L1' } }
      const ledger = [{ id: 1, employee_id: E1, license_generation: 'L1', license_expiry_date: '2027-01-01', conflicted: false, source: 'backfill', recorded_at: '2025-01-01T00:00:00+00:00' }]
      const db = fakeDb({ employee_document_records: [], employees: emps, doc201_scan_history: [row], employee_document_records_audit: [lw],
        doc201_license_versions: ledger, doc201_license_scan_proofs: [] })
      expect((await resolveRenewalScans(db, [lesc('A', '2027-01-01')])).get('A')).toEqual({ state: 'none' })
      // ... and the reader no longer reads the audit trail or the ledger for a Security License at all
      expect(db.calls.filter((c) => c.table === 'employee_document_records_audit' || c.table === 'doc201_license_versions')).toEqual([])
    })

    it('the proof must name this expiry, this record, this file and this employee', async () => {
      const e = lesc('A', '2027-01-01')
      expect((await run([proof(row, '2028-01-01')], [e])).get('A')).toEqual({ state: 'none' })
      expect((await run([proof({ ...row, record_id: 'OTHER' }, '2027-01-01')], [e])).get('A')).toEqual({ state: 'none' })
      expect((await run([proof({ ...row, file_path: `${E1}/lesc/other.pdf` }, '2027-01-01')], [e])).get('A')).toEqual({ state: 'none' })
      expect((await run([proof(row, '2027-01-01', { employee_id: 'someone-else' })], [e])).get('A')).toEqual({ state: 'none' })
      expect((await run([proof(row, '2027-01-01')], [e])).get('A')).toMatchObject(found)
    })

    it('R2-B1: a scan stamped with a token assigned in the same transaction leaves no proof, so it is not offered whatever else agrees', async () => {
      // the raw "stamp with T, then set the employee to T" sequence: stamp, ledger and audit all agree, the writers never ran
      const stamped = rec({ id: 'RL', document_type_id: T_LESC, expiry_date: '2027-01-01', file_path: row.file_path, file_license_generation: 'T' })
      const r = await run([], [lesc('OLD', '2027-01-01'), lesc('NEW', '2031-01-01')], { employee_document_records: [stamped], doc201_scan_history: [] })
      expect(r.get('OLD')).toEqual({ state: 'none' })
      expect(r.get('NEW')).toEqual({ state: 'none' })
    })

    it('a licence expiry-only edit after the scan: the new renewal does not get the old scan, the old renewal still does', async () => {
      const r = await run([proof(row, '2027-01-01')], [lesc('OLD', '2027-01-01'), lesc('NEW', '2028-01-01')])
      expect(r.get('OLD')).toMatchObject(found)
      expect(r.get('NEW')).toEqual({ state: 'none' })
    })

    it('the current record\'s own file, whose licence has moved on, still answers the renewal it has a proof for (2a), and only that one', async () => {
      const current = cur(row.file_path)
      const r = await run([proof(current as any, '2027-01-01', { record_id: 'RL', file_path: row.file_path })], [lesc('OLD', '2027-01-01'), lesc('NEW', '2031-01-01')],
        { employee_document_records: [current], doc201_scan_history: [] })
      expect(r.get('OLD')).toMatchObject({ state: 'found', file: { filePath: row.file_path, from: 'record' } })
      expect(r.get('NEW')).toEqual({ state: 'none' })
    })

    it('a current file with no proof row is not offered through 2a (record expiry moved on, no stamp-based fallback)', async () => {
      const current = cur(`${E1}/lesc/cur.pdf`, { expiry_date: '2030-01-01' })
      const r = await run([], [lesc('A', '2027-01-01')], { employee_document_records: [current], doc201_scan_history: [] })
      expect(r.get('A')).toEqual({ state: 'none' })
    })

    it('step 1 still wins first: the current record stamped with the current licence token answers without reading the proofs', async () => {
      const current = rec({ id: 'RL', document_type_id: T_LESC, expiry_date: null, generation: null, file_generation: null, file_license_generation: 'L9', file_path: `${E1}/lesc/cur.pdf` })
      const db = fakeDb({ employee_document_records: [current], employees: emps, doc201_scan_history: [row] }, { fail: ['doc201_license_scan_proofs'] })
      const r = await resolveRenewalScans(db, [lesc('A', '2031-01-01')])
      expect(r.get('A')).toMatchObject({ state: 'found', file: { filePath: current.file_path, from: 'record' } })
    })

    it('a proven scan of a record that is not an archived candidate (no record id, another type, outside the folder) is never offered', async () => {
      const noRecord = { ...row, record_id: null }
      const wrongType = { ...row, document_type_id: 'type-x' }
      const outside = { ...row, file_path: 'elsewhere/f.pdf' }
      for (const h of [noRecord, wrongType, outside]) {
        expect((await run([proof(h as any, '2027-01-01')], [lesc('A', '2027-01-01')], { doc201_scan_history: [h] })).get('A')).toEqual({ state: 'none' })
      }
    })

    it('an unproven archived scan does not hide the submission upload behind it', async () => {
      const sub = { id: 'S1', employee_id: E1, file_path: `renewals/${E1}/up.png`, file_name: 'up.png', mime_type: 'image/png' }
      const r = await run([], [lesc('B', '2027-01-01', { submissionId: 'S1' })], { doc201_renewal_submissions: [sub] })
      expect(r.get('B')).toMatchObject({ file: { from: 'submission' } })
    })

    it('several proven archived scans for the same expiry: the highest id wins, not the newer superseded_at (R-2)', async () => {
      // the timestamp-newer file deliberately has the LOWER id: archive time is the transaction start, the id is the order the rows were inserted
      const hiId = hist(3, { document_type_id: T_LESC, doc_key: 'security_license', record_id: 'RL', superseded_at: '2027-05-01T00:00:00Z' })
      const loId = hist(2, { document_type_id: T_LESC, doc_key: 'security_license', record_id: 'RL', superseded_at: '2027-06-01T00:00:00Z' })
      const r = await run([proof(hiId, '2027-01-01'), proof(loId, '2027-01-01')], [lesc('A', '2027-01-01')], { doc201_scan_history: [hiId, loId] })
      expect(r.get('A')).toMatchObject({ file: { filePath: hiId.file_path } })
    })

    // R2-B2: the plain attach path replaces the file and keeps the old stamp; the writers are not involved, so no proof is written.
    describe('a replacement attached by the plain path (R2-B2)', () => {
      const F1 = row.file_path
      const F2 = `${E1}/lesc/replacement.pdf`
      const a = lesc('A', '2027-01-01')

      it('the licence moved on, the record still stored at X, F2 attached with F1\'s stamp: F2 is not X\'s scan, and the older proven F1 is NOT offered either', async () => {
        const attached = cur(F2, { file_license_generation: 'L1' }) // the kept stamp F1 had; the licence is L9/2031 now
        const r = await run([proof(row, '2027-01-01')], [a], { employee_document_records: [attached] })
        expect(r.get('A')).toEqual({ state: 'none' })
      })

      it('... and not even the submission upload is offered in its place', async () => {
        const sub = { id: 'S1', employee_id: E1, file_path: `renewals/${E1}/up.png`, file_name: 'up.png', mime_type: 'image/png' }
        const r = await run([proof(row, '2027-01-01')], [lesc('B', '2027-01-01', { submissionId: 'S1' })],
          { employee_document_records: [cur(F2)], doc201_renewal_submissions: [sub] })
        expect(r.get('B')).toEqual({ state: 'none' })
      })

      it('F2 with its own proof for X is the scan (the validated writers prove replacements)', async () => {
        const r = await run([proof(row, '2027-01-01'), proof({ record_id: 'RL', file_path: F2 }, '2027-01-01')], [a], { employee_document_records: [cur(F2)] })
        expect(r.get('A')).toMatchObject({ state: 'found', file: { filePath: F2, from: 'record' } })
      })

      it('F2 stored against a LATER expiry (the record moved on): it is not X\'s concern, the proven F1 stays X\'s scan', async () => {
        const later = cur(F2, { expiry_date: '2030-01-01' })
        const r = await run([proof(row, '2027-01-01'), proof({ record_id: 'RL', file_path: F2 }, '2030-01-01')], [a, lesc('B', '2030-01-01')], { employee_document_records: [later] })
        expect(r.get('A')).toMatchObject(found)
        expect(r.get('B')).toMatchObject({ state: 'found', file: { filePath: F2, from: 'record' } })
      })
    })

    // R3-F1: the licence moved on employees alone (import / manual licence write), so the record's expiry LAGS (still X) while the employee is at
    // Y. A scan-only upload F2 is proven for Y (the employee's expiry), not for X; it must not erase X's proven F1, before or after it is archived.
    describe('a lagging record: the licence moved to Y on employees only (R3-F1)', () => {
      const X = '2027-01-01'
      const Y = '2030-01-01'
      const lagEmps = [{ id: E1, license_expiry_date: Y, license_generation: 'L2' }]
      const f1 = hist(1, { document_type_id: T_LESC, doc_key: 'security_license', record_id: 'RL', for_expiry: X, superseded_at: '2028-01-01T00:00:00Z' })
      const f2 = { record_id: 'RL', file_path: `${E1}/lesc/f2.pdf` }
      const lag = (over: Record<string, unknown> = {}) => cur(f2.file_path, { expiry_date: X, file_license_generation: 'L2', ...over })
      const events = [lesc('X', X), lesc('Y', Y)]

      it('F2 is the current file (proven for Y): X still shows F1, Y shows F2', async () => {
        const r = await run([proof(f1, X), proof(f2, Y)], events, { employees: lagEmps, doc201_scan_history: [f1], employee_document_records: [lag()] })
        expect(r.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path, from: 'history' } })
        expect(r.get('Y')).toMatchObject({ state: 'found', file: { filePath: f2.file_path, from: 'record' } })
      })

      it('F2 is archived under the record\'s lagging expiry (for_expiry = X): X still shows F1, Y shows F2', async () => {
        const archived = hist(2, { document_type_id: T_LESC, doc_key: 'security_license', record_id: 'RL', for_expiry: X, superseded_at: '2028-06-01T00:00:00Z', file_path: f2.file_path })
        const r = await run([proof(f1, X), proof(f2, Y)], events, { employees: lagEmps, doc201_scan_history: [f1, archived], employee_document_records: [] })
        expect(r.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path, from: 'history' } })
        expect(r.get('Y')).toMatchObject({ state: 'found', file: { filePath: f2.file_path, from: 'history' } })
      })

      it('fail closed: a lagging current file stamped with the employee\'s token but with NO proof row (a manual or attach write) supersedes F1; nothing is inferred from the live stamp', async () => {
        const r = await run([proof(f1, X)], [lesc('X', X)], { employees: lagEmps, doc201_scan_history: [f1], employee_document_records: [lag()] })
        expect(r.get('X')).toEqual({ state: 'none' })
      })

      it('... while the same file WITH a proof row for Y (the scan-only writer) leaves F1 as X\'s scan', async () => {
        const r = await run([proof(f1, X), proof(f2, Y)], [lesc('X', X)], { employees: lagEmps, doc201_scan_history: [f1], employee_document_records: [lag()] })
        expect(r.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path, from: 'history' } })
      })

      it('a current file stamped with a STALE token and stored against X (a plain attach) also supersedes it', async () => {
        const r = await run([proof(f1, X)], [lesc('X', X)], { employees: lagEmps, doc201_scan_history: [f1], employee_document_records: [lag({ file_license_generation: 'L1' })] })
        expect(r.get('X')).toEqual({ state: 'none' })
      })

      it('a later archived file with no proof at all still suppresses F1 (only a proof for ANOTHER expiry exempts it)', async () => {
        const archived = hist(2, { document_type_id: T_LESC, doc_key: 'security_license', record_id: 'RL', for_expiry: X, superseded_at: '2028-06-01T00:00:00Z', file_path: f2.file_path })
        const r = await run([proof(f1, X)], [lesc('X', X)], { employees: lagEmps, doc201_scan_history: [f1, archived], employee_document_records: [] })
        expect(r.get('X')).toEqual({ state: 'none' })
      })
    })

    // A proven scan F is not offered while a LATER file of the same record filed against the same expiry has no proof (archived or current).
    describe('a later archived file for the same expiry without a proof', () => {
      const arch = (id: number, forExpiry: string | null, at: string | null, over: Record<string, unknown> = {}) =>
        hist(id, { document_type_id: T_LESC, doc_key: 'security_license', record_id: 'RL', for_expiry: forExpiry, superseded_at: at, ...over })
      const f1 = arch(1, '2027-01-01', '2028-01-01T00:00:00Z')
      const f2 = arch(2, '2027-01-01', '2028-06-01T00:00:00Z') // attached after the licence moved on, archived by the renewal to Y
      const current = (path: string) => cur(path, { expiry_date: '2030-01-01' })                // F3: the current file, stored against Y
      const f3 = { record_id: 'RL', file_path: `${E1}/lesc/f3.pdf` }
      const X = lesc('X', '2027-01-01')
      const runH = (proofs: Record<string, unknown>[], history: Record<string, unknown>[], events: RenewalScanEvent[]) =>
        run(proofs, events, { doc201_scan_history: history, employee_document_records: [current(f3.file_path)] })

      it('F1 proven, F2 archived unproven for X, F3 current and proven for Y: the X renewal shows none (not F1), the Y renewal gets F3', async () => {
        const r = await runH([proof(f1, '2027-01-01'), proof(f3, '2030-01-01')], [f1, f2], [X, lesc('Y', '2030-01-01')])
        expect(r.get('X')).toEqual({ state: 'none' })
        expect(r.get('Y')).toMatchObject({ state: 'found', file: { filePath: f3.file_path, from: 'record' } })
      })

      it('... and not even the submission upload is offered for X', async () => {
        const sub = { id: 'S1', employee_id: E1, file_path: `renewals/${E1}/up.png`, file_name: 'up.png', mime_type: 'image/png' }
        const r = await run([proof(f1, '2027-01-01')], [lesc('B', '2027-01-01', { submissionId: 'S1' })],
          { doc201_scan_history: [f1, f2], employee_document_records: [current(f3.file_path)], doc201_renewal_submissions: [sub] })
        expect(r.get('B')).toEqual({ state: 'none' })
      })

      it('F1 proven, F2 archived and itself proven for X, F3 current for Y: F2 (the newest proven) is offered', async () => {
        const r = await runH([proof(f1, '2027-01-01'), proof(f2, '2027-01-01'), proof(f3, '2030-01-01')], [f1, f2], [X])
        expect(r.get('X')).toMatchObject({ state: 'found', file: { filePath: f2.file_path, from: 'history' } })
      })

      it('an UNPROVEN next file suppresses F1 whatever its for_expiry (the owner\'s era rule); a next file proven for its own expiry keeps F1', async () => {
        const other = arch(2, '2028-01-01', '2028-06-01T00:00:00Z')
        const unproven = await runH([proof(f1, '2027-01-01'), proof(f3, '2030-01-01')], [f1, other], [X])
        expect(unproven.get('X')).toEqual({ state: 'none' })
        const proven = await runH([proof(f1, '2027-01-01'), proof(other, '2028-01-01'), proof(f3, '2030-01-01')], [f1, other], [X])
        expect(proven.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path, from: 'history' } })
      })

      // F3 (the current file) is given an explicit proof for Y so these cases isolate the archive ordering.
      it('an EARLIER (lower id, older time) unproven archived row for X does not suppress F1; a higher id does, the id (not the time) decides', async () => {
        const earlier = arch(0, '2027-01-01', '2027-06-01T00:00:00Z')
        const r1 = await runH([proof(f1, '2027-01-01'), proof(f3, '2030-01-01')], [earlier, f1], [X])
        expect(r1.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path } })
        const sameInstant = arch(3, '2027-01-01', f1.superseded_at as string)
        expect((await runH([proof(f1, '2027-01-01'), proof(f3, '2030-01-01')], [f1, sameInstant], [X])).get('X')).toEqual({ state: 'none' })
        const lowerId = arch(0, '2027-01-01', f1.superseded_at as string)
        expect((await runH([proof(f1, '2027-01-01'), proof(f3, '2030-01-01')], [f1, lowerId], [X])).get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path } })
        // a higher id with an OLDER time (inverted transaction start) is still a successor
        const higherIdOlderTime = arch(4, '2027-01-01', '2027-06-01T00:00:00Z')
        expect((await runH([proof(f1, '2027-01-01'), proof(f3, '2030-01-01')], [f1, higherIdOlderTime], [X])).get('X')).toEqual({ state: 'none' })
      })

      it('fail closed: a purged later row, an unknown for_expiry or an unreadable archive time still suppress F1; a later row of another record does not', async () => {
        const ps = [proof(f1, '2027-01-01'), proof(f3, '2030-01-01')]
        for (const later of [arch(2, '2027-01-01', '2028-06-01T00:00:00Z', { purge_state: 'purged' }), arch(2, null, '2028-06-01T00:00:00Z'),
          arch(2, '2027-01-01', null), arch(2, '2027-01-01', 'not a date')]) {
          expect((await runH(ps, [f1, later], [X])).get('X')).toEqual({ state: 'none' })
        }
        // today's second check is kept (additive): a LOWER-id row with an unreadable archive time for X still suppresses F1
        expect((await runH(ps, [f1, arch(0, '2027-01-01', null)], [X])).get('X')).toEqual({ state: 'none' })
        const elsewhere = arch(2, '2027-01-01', '2028-06-01T00:00:00Z', { record_id: 'OTHER' })
        expect((await runH(ps, [f1, elsewhere], [X])).get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path } })
      })

      it('a purged proven row is never offered', async () => {
        const purged = arch(1, '2027-01-01', '2028-01-01T00:00:00Z', { purge_state: 'purged' })
        expect((await runH([proof(purged, '2027-01-01')], [purged], [X])).get('X')).toEqual({ state: 'none' })
      })
    })

    // #1868 / R-14: once the licence has moved on, X's older proven scan F is offered only if the record's FIRST later file (by history id,
    // then the current file) is absent or proven only for other expiries, NO later file is proven for X, and today's two checks pass.
    describe('the era rule (#1868, R-14)', () => {
      const X = '2027-01-01'
      const Y = '2030-01-01'
      const Z = '2033-01-01'
      const arch = (id: number, forExpiry: string | null, over: Record<string, unknown> = {}) =>
        hist(id, { document_type_id: T_LESC, doc_key: 'security_license', record_id: 'RL', for_expiry: forExpiry, superseded_at: `2028-01-0${id}T00:00:00Z`, ...over })
      const file = (name: string) => ({ record_id: 'RL', file_path: `${E1}/lesc/${name}.pdf` })
      const at = (expiry: string, token: string) => [{ id: E1, license_expiry_date: expiry, license_generation: token }]
      const sub = { id: 'S1', employee_id: E1, file_path: `renewals/${E1}/up.png`, file_name: 'up.png', mime_type: 'image/png' }
      const f1 = arch(1, X)

      it('#1868: F2 plain-attached, expiry-only edit to Y, then F4 proven Y archives F2 (for_expiry Y): X is none at each step, Y finds F4', async () => {
        const f2 = file('f2')
        const f4 = file('f4')
        // after the edit to Y: F1 archived (proven X), F2 the current file (unproven, kept the old stamp), the licence at Y
        const edited = await run([proof(f1, X)], [lesc('X', X)],
          { employees: at(Y, 'L2'), doc201_scan_history: [f1], employee_document_records: [cur(f2.file_path, { expiry_date: Y, file_license_generation: 'L1' })] })
        expect(edited.get('X')).toEqual({ state: 'none' })
        // after the approval: F2 archived (for_expiry Y, unproven), F4 current and proven Y
        const f2Arch = arch(2, Y, { file_path: f2.file_path })
        const approved = await run([proof(f1, X), proof(f4, Y)], [lesc('X', X), lesc('Y', Y)],
          { employees: at(Y, 'L2'), doc201_scan_history: [f1, f2Arch], employee_document_records: [cur(f4.file_path, { expiry_date: Y, file_license_generation: 'L2' })] })
        expect(approved.get('X')).toEqual({ state: 'none' })
        expect(approved.get('Y')).toMatchObject({ state: 'found', file: { filePath: f4.file_path, from: 'record' } })
      })

      it('inverted transaction start: F2 (unproven) has a LOWER superseded_at but a HIGHER id than F1, then F3 proven Y: X is none (F2 is next by id)', async () => {
        const f2 = arch(2, Y, { superseded_at: '2027-12-01T00:00:00Z' })
        const f1Late = arch(1, X, { superseded_at: '2028-01-01T00:00:00Z' })
        const f3 = file('f3')
        const r = await run([proof(f1Late, X), proof(f3, Y)], [lesc('X', X)],
          { employees: at(Y, 'L2'), doc201_scan_history: [f1Late, f2], employee_document_records: [cur(f3.file_path, { expiry_date: Y, file_license_generation: 'L2' })] })
        expect(r.get('X')).toEqual({ state: 'none' })
      })

      it('#1869 / #1871 with the manual-writer proof (F3 proven for Y): X keeps F1 while F3 is current and after F3 is archived (for_expiry X)', async () => {
        const f3 = file('f3')
        const current = await run([proof(f1, X), proof(f3, Y)], [lesc('X', X), lesc('Y', Y)],
          { employees: at(Y, 'L2'), doc201_scan_history: [f1], employee_document_records: [cur(f3.file_path, { expiry_date: Y, file_license_generation: 'L2' })] })
        expect(current.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path, from: 'history' } })
        expect(current.get('Y')).toMatchObject({ state: 'found', file: { filePath: f3.file_path, from: 'record' } })
        const f3Arch = arch(2, X, { file_path: f3.file_path })
        const archived = await run([proof(f1, X), proof(f3, Y)], [lesc('X', X), lesc('Y', Y)], { employees: at(Y, 'L2'), doc201_scan_history: [f1, f3Arch], employee_document_records: [] })
        expect(archived.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path, from: 'history' } })
        expect(archived.get('Y')).toMatchObject({ state: 'found', file: { filePath: f3.file_path, from: 'history' } })
      })

      it('the next file proven only for another expiry ends X\'s era: F is offered', async () => {
        const g = arch(2, Y)
        const r = await run([proof(f1, X), proof(g, Y)], [lesc('X', X)], { employees: at(Y, 'L2'), doc201_scan_history: [f1, g] })
        expect(r.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path } })
      })

      it('the next file proven for X but purged (so it cannot be offered) is X\'s newer scan: none, not F', async () => {
        const g = arch(2, X, { purge_state: 'purged' })
        const r = await run([proof(f1, X), proof(g, X)], [lesc('X', X)], { employees: at(Y, 'L2'), doc201_scan_history: [f1, g] })
        expect(r.get('X')).toEqual({ state: 'none' })
      })

      it('only the FIRST successor ends the era: a later row whose for_expiry is neither X nor NULL does not hide F; one for X still does', async () => {
        const g = arch(2, Y)
        const u = arch(3, Z)
        const ok = await run([proof(f1, X), proof(g, Y)], [lesc('X', X)], { employees: at(Z, 'L3'), doc201_scan_history: [f1, g, u] })
        expect(ok.get('X')).toMatchObject({ state: 'found', file: { filePath: f1.file_path } })
        const uX = arch(3, X)
        const hidden = await run([proof(f1, X), proof(g, Y)], [lesc('X', X)], { employees: at(Z, 'L3'), doc201_scan_history: [f1, g, uX] })
        expect(hidden.get('X')).toEqual({ state: 'none' })
      })

      it('a next file with a NULL for_expiry and no proof: none', async () => {
        const n = arch(2, null)
        const r = await run([proof(f1, X)], [lesc('X', X)], { employees: at(Y, 'L2'), doc201_scan_history: [f1, n] })
        expect(r.get('X')).toEqual({ state: 'none' })
      })

      // Fable 3: F1 proven X; approval with the wrong date Y -> G proven Y; HR corrects back to X and K is saved unproven (G archived for X);
      // the licence moves to Z and K is archived (for X). Naively "G ends the era" would offer F1; the additive rule keeps main's none.
      it('Fable sequence 1: F1 proven X, G proven Y, K unproven archived for X, licence at Z: X is none', async () => {
        const g = arch(2, X)
        const k = arch(3, X)
        const r = await run([proof(f1, X), proof(g, Y)], [lesc('X', X)], { employees: at(Z, 'L3'), doc201_scan_history: [f1, g, k] })
        expect(r.get('X')).toEqual({ state: 'none' })
      })

      it('Fable sequence 2: the same with K proven for X and then purged: X is none', async () => {
        const g = arch(2, X)
        const k = arch(3, X, { purge_state: 'purged' })
        const r = await run([proof(f1, X), proof(g, Y), proof(k, X)], [lesc('X', X)], { employees: at(Z, 'L3'), doc201_scan_history: [f1, g, k] })
        expect(r.get('X')).toEqual({ state: 'none' })
      })

      it('an era-rule none skips step 3: the submission upload is not offered (current-file successor and archived-successor variants)', async () => {
        const f2 = file('f2')
        const withSub = lesc('B', X, { submissionId: 'S1' })
        const currentSucc = await run([proof(f1, X)], [withSub],
          { employees: at(Y, 'L2'), doc201_scan_history: [f1], employee_document_records: [cur(f2.file_path, { expiry_date: Y, file_license_generation: 'L1' })], doc201_renewal_submissions: [sub] })
        expect(currentSucc.get('B')).toEqual({ state: 'none' })
        const archivedSucc = await run([proof(f1, X)], [withSub],
          { employees: at(Y, 'L2'), doc201_scan_history: [f1, arch(2, Y, { file_path: f2.file_path })], employee_document_records: [], doc201_renewal_submissions: [sub] })
        expect(archivedSucc.get('B')).toEqual({ state: 'none' })
      })

      it('other documents are unchanged: a later UNPROVEN-by-audit row of another expiry does not end an NBI scan', async () => {
        const nbi1 = hist(1, { for_expiry: '2027-01-01' })
        const nbi2 = hist(2, { for_expiry: '2028-01-01', superseded_at: '2028-06-01T00:00:00Z' })
        const db = fakeDb({ employee_document_records: [], doc201_scan_history: [nbi1, nbi2], employee_document_records_audit: [wrote(nbi1)] })
        expect((await resolveRenewalScans(db, [ev('A', { newExpiry: '2027-01-01' })])).get('A')).toMatchObject({ state: 'found', file: { filePath: nbi1.file_path } })
      })
    })

    describe('a failed proof read', () => {
      const proofsDown = { fail: ['doc201_license_scan_proofs'] }
      const err = () => vi.spyOn(console, 'error').mockImplementation(() => {})

      it('is "error" for the Security License event that needed it, never "none" or an older scan', async () => {
        const spy = err()
        const r = await run([proof(row, '2027-01-01')], [lesc('A', '2027-01-01')], {}, proofsDown)
        expect(r.get('A')).toEqual({ state: 'error' })
        spy.mockRestore()
      })

      it('... also when only the record\'s current file is the candidate', async () => {
        const spy = err()
        const r = await run([], [lesc('A', '2027-01-01')], { employee_document_records: [cur(`${E1}/lesc/cur.pdf`, { expiry_date: '2030-01-01' })], doc201_scan_history: [] }, proofsDown)
        expect(r.get('A')).toEqual({ state: 'error' })
        spy.mockRestore()
      })

      it('leaves non-LESC events, LESC events answered at step 1 and LESC events without a candidate alone', async () => {
        const spy = err()
        const current = rec({ id: 'RL', document_type_id: T_LESC, expiry_date: null, generation: null, file_generation: null, file_license_generation: 'L9', file_path: `${E1}/lesc/cur.pdf` })
        const events = [
          lesc('STEP1', '2031-01-01'), // answered by the current record
          lesc('NEEDS', '2027-01-01'), // the archived scan: the proofs decide
          ev('NBI'),                   // not Security License
        ]
        const r = await run([proof(row, '2027-01-01')], events, { employee_document_records: [current, rec()] }, proofsDown)
        expect(r.get('STEP1')).toMatchObject({ state: 'found', file: { from: 'record' } })
        expect(r.get('NEEDS')).toEqual({ state: 'error' })
        expect(r.get('NBI')).toMatchObject({ state: 'found', file: { from: 'record' } })
        const none = await resolveRenewalScans(fakeDb({ employee_document_records: [], employees: emps, doc201_scan_history: [] }, proofsDown), [lesc('N', '2027-01-01')])
        expect(none.get('N')).toEqual({ state: 'none' })
        spy.mockRestore()
      })

      it('a failure on a LATER page of the proofs is "error" too; a proof table spanning pages is read whole', async () => {
        const spy = err()
        const many = Array.from({ length: 1000 }, (_, i) => proof({ record_id: `X${i}`, file_path: `${E1}/lesc/x${i}.pdf` }, '2000-01-01'))
        const all = [...many, proof(row, '2027-01-01')]
        expect((await run(all, [lesc('A', '2027-01-01')])).get('A')).toMatchObject(found)
        expect((await run(all, [lesc('A', '2027-01-01')], {}, { failLater: ['doc201_license_scan_proofs'] })).get('A')).toEqual({ state: 'error' })
        spy.mockRestore()
      })

      it('a failed AUDIT read does not matter to a Security License (the audit is not its proof)', async () => {
        const spy = err()
        const r = await run([proof(row, '2027-01-01')], [lesc('A', '2027-01-01')], {}, { fail: ['employee_document_records_audit'] })
        expect(r.get('A')).toMatchObject(found)
        spy.mockRestore()
      })
    })

    it('the proofs are read only for Security License employees that have a candidate, one query per chunk of at most 25', async () => {
      const db = fakeDb({ employee_document_records: [], employees: emps, doc201_scan_history: [row], doc201_license_scan_proofs: [proof(row, '2027-01-01')] })
      await resolveRenewalScans(db, [lesc('A', '2027-01-01'), lesc('B', '2028-01-01')])
      expect(db.calls.filter((c) => c.table === 'doc201_license_scan_proofs')).toEqual([{ table: 'doc201_license_scan_proofs', col: 'employee_id', n: 1 }])
      const none = fakeDb({ employee_document_records: [], employees: emps, doc201_scan_history: [] })
      await resolveRenewalScans(none, [lesc('A', '2027-01-01'), ev('B', { newExpiry: '2027-01-01' })])
      expect(none.calls.filter((c) => c.table === 'doc201_license_scan_proofs')).toHaveLength(0)

      const ids = Array.from({ length: 60 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
      const rows = ids.map((id, i) => hist(i + 1, { employee_id: id, document_type_id: T_LESC, doc_key: 'security_license', record_id: `R${i}`, file_path: `${id}/lesc/f.pdf` }))
      const wide = fakeDb({ employee_document_records: [], employees: [], doc201_scan_history: rows, doc201_license_scan_proofs: [] })
      await resolveRenewalScans(wide, ids.map((employeeId, i) => lesc(`E${i}`, '2027-01-01', { employeeId })))
      const proofIns = wide.calls.filter((c) => c.table === 'doc201_license_scan_proofs')
      expect(proofIns).toHaveLength(3)
      expect(Math.max(...proofIns.map((c) => c.n))).toBeLessThanOrEqual(25)
    })
  })

  it('submission fallback (submission-backed only, last): its own upload; another guard\'s submission or a hand renewal gets none', async () => {
    const sub = { id: 'S1', employee_id: E1, file_path: `renewals/${E1}/up.png`, file_name: 'up.png', mime_type: 'image/png' }
    const db = fakeDb({ doc201_renewal_submissions: [sub, { ...sub, id: 'S2', employee_id: 'someone-else' }] })
    const r = await resolveRenewalScans(db, [ev('A', { submissionId: 'S1' }), ev('B', { submissionId: 'S2' }), ev('C')])
    expect(r.get('A')).toEqual({ state: 'found', file: { filePath: `renewals/${E1}/up.png`, fileName: 'up.png', mimeType: 'image/png', from: 'submission' } })
    expect(r.get('B')).toEqual({ state: 'none' })
    expect(r.get('C')).toEqual({ state: 'none' })
  })

  it('canonical copy wins over the submission upload', async () => {
    const db = fakeDb({
      employee_document_records: [rec()],
      doc201_renewal_submissions: [{ id: 'S1', employee_id: E1, file_path: `renewals/${E1}/up.png`, file_name: 'up.png', mime_type: 'image/png' }],
    })
    expect((await resolveRenewalScans(db, [ev('A', { submissionId: 'S1' })])).get('A')).toMatchObject({ file: { from: 'record' } })
  })

  it('a file outside the guard\'s own folder is never offered', async () => {
    const db = fakeDb({ employee_document_records: [rec({ file_path: 'other-guard/nbi/new.pdf' })] })
    expect((await resolveRenewalScans(db, [ev('A')])).get('A')).toEqual({ state: 'none' })
  })

  it('Security License: the licence date and generation live on employees', async () => {
    const lescRec = rec({ document_type_id: T_LESC, expiry_date: null, generation: null, file_generation: null, file_license_generation: 'L2' })
    const e = ev('A', { documentTypeId: T_LESC, docKey: 'lesc' })
    const ok = fakeDb({ employee_document_records: [lescRec], employees: [{ id: E1, license_expiry_date: '2029-01-01', license_generation: 'L2' }] })
    expect((await resolveRenewalScans(ok, [e])).get('A')).toMatchObject({ state: 'found', file: { from: 'record' } })
    const stale = fakeDb({ employee_document_records: [lescRec], employees: [{ id: E1, license_expiry_date: '2029-01-01', license_generation: 'L3' }] })
    expect((await resolveRenewalScans(stale, [e])).get('A')).toEqual({ state: 'none' })
  })

  it('a lookup error is "error", never "none" (records, history, submissions, employees; a thrown read too)', async () => {
    const sub = ev('S', { submissionId: 'S1' })
    expect((await resolveRenewalScans(fakeDb({}, { fail: ['employee_document_records'] }), [ev('A')])).get('A')).toEqual({ state: 'error' })
    expect((await resolveRenewalScans(fakeDb({ employee_document_records: [] }, { fail: ['doc201_scan_history'] }), [ev('A')])).get('A')).toEqual({ state: 'error' })
    expect((await resolveRenewalScans(fakeDb({ employee_document_records: [] }, { fail: ['doc201_renewal_submissions'] }), [sub])).get('S')).toEqual({ state: 'error' })
    expect((await resolveRenewalScans(fakeDb({ employee_document_records: [] }, { throwOn: ['doc201_scan_history'] }), [ev('A')])).get('A')).toEqual({ state: 'error' })
    const lesc = ev('L', { documentTypeId: T_LESC, docKey: 'lesc' })
    expect((await resolveRenewalScans(fakeDb({ employee_document_records: [] }, { fail: ['employees'] }), [lesc])).get('L')).toEqual({ state: 'error' })
  })

  it('a failed history read does not poison a row the current record already answers', async () => {
    const db = fakeDb({ employee_document_records: [rec()] }, { fail: ['doc201_scan_history'] })
    expect((await resolveRenewalScans(db, [ev('A')])).get('A')).toMatchObject({ state: 'found', file: { from: 'record' } })
  })

  it('reads in chunks of at most 25 ids per .in()', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    const db = fakeDb({})
    await resolveRenewalScans(db, ids.map((employeeId, i) => ev(`E${i}`, { employeeId, submissionId: `s${i}` })))
    const idIns = db.calls.filter((c) => ['employee_id', 'id'].includes(c.col))
    expect(idIns.length).toBeGreaterThan(3)
    expect(Math.max(...idIns.map((c) => c.n))).toBeLessThanOrEqual(25)
  })

  // #1827: a chunk's answer can be longer than the API row cap; it is paged to the end, never read as a failure or cut short.
  describe('paging past the 1,000-row API cap (#1827)', () => {
    const others = Array.from({ length: 1000 }, (_, i) => hist(i + 100, { for_expiry: '1999-01-01' }))
    const target = hist(5000, { for_expiry: '2027-01-01', superseded_at: '2028-05-01T00:00:00Z' })
    const base = { employee_document_records: [] as Record<string, unknown>[] }

    it('a history answer of 1,000 + 3 rows is read whole: the renewal whose scan sits on the second page resolves', async () => {
      const rows = [...others, hist(5001), hist(5002), target]
      const db = fakeDb({ ...base, doc201_scan_history: rows, employee_document_records_audit: [wrote(target)] })
      const r = await resolveRenewalScans(db, [ev('A', { newExpiry: '2027-01-01' })])
      expect(r.get('A')).toMatchObject({ state: 'found', file: { filePath: target.file_path, from: 'history' } })
      expect(db.pages.filter((p) => p.table === 'doc201_scan_history').map((p) => p.from)).toEqual([0, 1000])
    })

    it('exactly 1,000 rows is read whole too (the empty next page ends it): none, not an error', async () => {
      const db = fakeDb({ ...base, doc201_scan_history: others })
      expect((await resolveRenewalScans(db, [ev('A', { newExpiry: '1999-01-01' })])).get('A')).toEqual({ state: 'none' })
    })

    it('a failure on the SECOND page is "error" for that chunk\'s events, never "none"', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      const db = fakeDb({ ...base, doc201_scan_history: [...others, target], employee_document_records_audit: [wrote(target)] }, { failLater: ['doc201_scan_history'] })
      expect((await resolveRenewalScans(db, [ev('A', { newExpiry: '2027-01-01' })])).get('A')).toEqual({ state: 'error' })
      err.mockRestore()
    })

    it('the audit read pages too: a writing row past the first 1,000 rows still proves the scan; a later-page failure is "error"', async () => {
      const noise = Array.from({ length: 1000 }, (_, i) => edited({ ...target, record_id: 'R1' }, '2030-01-01', { changed_at: String(i) }))
      const tables = { ...base, doc201_scan_history: [target], employee_document_records_audit: [...noise, wrote(target)] }
      const e = ev('A', { newExpiry: '2027-01-01' })
      expect((await resolveRenewalScans(fakeDb(tables), [e])).get('A')).toMatchObject({ state: 'found', file: { from: 'history' } })
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      expect((await resolveRenewalScans(fakeDb(tables, { failLater: ['employee_document_records_audit'] }), [e])).get('A')).toEqual({ state: 'error' })
      err.mockRestore()
    })
  })

  it('no new expiry on the event: only a submission can answer', async () => {
    const db = fakeDb({ employee_document_records: [rec()] })
    expect((await resolveRenewalScans(db, [ev('A', { newExpiry: null })])).get('A')).toEqual({ state: 'none' })
  })
})

describe('probeRenewalScans', () => {
  it('maps found / none / error to available / none / unavailable', async () => {
    const db = fakeDb({ employee_document_records: [rec()] })
    // A found (record), B none (other expiry, no history), C error never happens here; use a separate failing db for it below.
    const r = await probeRenewalScans(db, [ev('A'), ev('B', { newExpiry: '2035-01-01' })])
    expect(r.get('A')).toBe('available')
    expect(r.get('B')).toBe('none')
    const bad = await probeRenewalScans(fakeDb({}, { fail: ['employee_document_records'] }), [ev('A')])
    expect(bad.get('A')).toBe('unavailable')
  })

  it('a thrown resolver marks every row unavailable and logs a constant message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await probeRenewalScans({ from: () => { throw new Error('x') } }, [ev('A'), ev('B')])
    expect([...r.values()]).toEqual(['unavailable', 'unavailable'])
    err.mockRestore()
  })
})

describe('renewalScanNoneWhy (the "No scan for this renewal" explanation, named from the renewal source)', () => {
  it('an Excel-import renewal says the import updates dates only and points to the 201 profile, for the Security License and every other document', () => {
    expect(RENEWAL_SCAN_NONE_WHY_IMPORT).toBe(
      "This renewal came from the Excel import, which updates dates only — no scan comes with it. Upload the scan on the guard's 201 profile.",
    )
    for (const k of ['lesc', 'nbi_clearance', 'psa_birth_certificate']) expect(renewalScanNoneWhy(k, 'import')).toBe(RENEWAL_SCAN_NONE_WHY_IMPORT)
  })

  it.each(['hand', 'renewal'] as const)('a %s row: the Security License gets the proof-table text (on or before 12 Nov 2026); every other document the generic one', (source) => {
    expect(renewalScanNoneWhy('lesc', source)).toBe(RENEWAL_SCAN_NONE_WHY_LESC)
    for (const k of ['nbi_clearance', 'psa_birth_certificate']) expect(renewalScanNoneWhy(k, source)).toBe(RENEWAL_SCAN_NONE_WHY_DEFAULT)
  })

  it('the texts stay distinct: only the Security License text names 12 Nov 2026, only the import text names the Excel import', () => {
    expect(RENEWAL_SCAN_NONE_WHY_LESC).toContain('on or before 12 Nov 2026')
    expect(RENEWAL_SCAN_NONE_WHY_DEFAULT).not.toContain('12 Nov')
    expect(RENEWAL_SCAN_NONE_WHY_IMPORT).not.toContain('12 Nov')
    expect(RENEWAL_SCAN_NONE_WHY_LESC).not.toContain('Excel')
    expect(RENEWAL_SCAN_NONE_WHY_DEFAULT).not.toContain('Excel')
  })
})
