import { describe, expect, it, vi } from 'vitest'

// The McDo UIR Stats tab loaders against a Supabase-shaped fake whose `from()` handle has ONLY select/insert/update/delete (like the real
// client): the filters (eq/contains/in/...) exist only on the builder `select()` returns. A loader that filters before select()
// crashes here with "q.eq is not a function". Synthetic data only.

type Row = Record<string, any>

const state = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  calls: [] as Array<{ table: string; head: boolean; filters: string[]; range: [number, number] | null }>,
  /** Tables read through the SESSION client (createClient); everything else came through the service-role client. */
  sessionTables: [] as string[],
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-11-13T00:00:00Z') }))
vi.mock('@/lib/mcdo-form/progress', () => ({ loadMcdoProgress: vi.fn(async () => ({ production: false, pace: { dayNumber: 1, sentToday: 0, dailyLimit: 5 }, newLane: { sentTodayAll: 0 } })) }))
vi.mock('../block-reasons', () => ({ blockReasons: () => [] }))
// the held loader reads through the session client; the same fake serves it
vi.mock('@/lib/supabase/server', async () => ({
  createClient: async () => {
    const fake = (await import('@/lib/supabase/admin')).createAdminClient() as { from: (t: string) => unknown }
    return { from: (t: string) => (state.sessionTables.push(t), fake.from(t)) }
  },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: (_cols?: string, opts?: { head?: boolean }) => {
        const rec = { table, head: !!opts?.head, filters: [] as string[], range: null as [number, number] | null }
        const wantCount = !!(opts as { count?: string } | undefined)?.count
        state.calls.push(rec)
        const preds: Array<(r: Row) => boolean> = []
        let limitN: number | null = null
        const rowsOf = () => (state.tables[table] ?? []).filter((r) => preds.every((p) => p(r)))
        const b: any = {
          eq: (c: string, v: unknown) => (rec.filters.push(`eq:${c}=${String(v)}`), preds.push((r) => r[c] === v), b),
          like: () => b,
          // only the "is not null" form is used by the loaders under test
          not: (c: string, _op: string, v: unknown) => (preds.push((r) => r[c] !== v && r[c] !== undefined), b),
          contains: (c: string, v: unknown[]) => (rec.filters.push(`contains:${c}`), preds.push((r) => v.every((x) => (r[c] ?? []).includes(x))), b),
          in: (c: string, v: unknown[]) => (preds.push((r) => v.includes(r[c])), b),
          order: () => b,
          limit: (n: number) => (limitN = n, b),
          range: (from: number, to: number) => (rec.range = [from, to], b),
          maybeSingle: async () => ({ data: rowsOf()[0] ?? null, error: null }),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            // like PostgREST: .limit(n) caps the rows, before any .range() window
            const all = limitN == null ? rowsOf() : rowsOf().slice(0, limitN)
            const page = rec.range ? all.slice(rec.range[0], rec.range[1] + 1) : all
            // like PostgREST: an exact-count read whose offset is beyond the total is a 416 / PGRST103 (no rows, no count), not an empty page
            if (!rec.head && wantCount && rec.range && rec.range[0] > 0 && rec.range[0] >= all.length) {
              return Promise.resolve({ data: null, count: null, error: { code: 'PGRST103', message: 'Requested range not satisfiable' } }).then(res, rej)
            }
            return Promise.resolve(rec.head ? { data: null, error: null, count: all.length } : { data: page, error: null, ...(wantCount ? { count: all.length } : {}) }).then(res, rej)
          },
        }
        return b
      },
      insert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    }),
  }),
}))

import { loadAlertsPage, loadOverviewPage, loadSettingsPage, loadTabCounts } from '../load-page'
import { loadHeld } from '@/app/dashboard/reports/securityassistant/uir/mcdo/held/load-held'

const baseTables = () => ({
  mcdo_form_settings: [{ id: true, ramp_day1: 5, ramp_days2to4: 10, ramp_after: 20, new_cap_run: 5, new_cap_day: 20 }],
  mcdo_mapping_state: [{ id: true, mapping_version: 3 }],
  mcdo_form_targets: [],
  mcdo_type_mappings: [],
  admin_notifications: [],
  mcdo_form_imports: [],
})

describe('McDo UIR Stats tab loaders', () => {
  it('Overview: counts every list, picks the first non-empty one and filters after select() (the from() handle has no eq/contains)', async () => {
    state.tables = {
      ...baseTables(),
      guard_uirs: [{ id: 'u1', uir_ref: 'UIR-1', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd1' }],
      mcdo_stores: [{ id: 'ms1', detachment_id: 'd1', store_name: 'Store A' }],
      uir_mcdo_sends: [
        { uir_id: 'u1', state: 'failed', incident_day: '2026-11-01', filed_at: '2026-11-01T01:00:00Z', last_error_code: 'E1' },
        { uir_id: 'u2', state: 'uncertain', incident_day: '2026-11-02', filed_at: '2026-11-02T01:00:00Z' },
        { uir_id: 'u3', state: 'held', hold_reasons: ['ai_failed'], incident_day: '2026-11-03', filed_at: '2026-11-03T01:00:00Z' },
        { uir_id: 'u4', state: 'held', hold_reasons: ['other'], incident_day: '2026-11-03', filed_at: '2026-11-03T02:00:00Z' },
      ],
    }
    state.calls = []
    const data = await loadOverviewPage({ canEdit: true })
    expect(data.attention.counts).toEqual({ failed: 1, uncertain: 1, duplicates: 0, 'ai-failed': 1, repeats: 0 })
    expect(data.attention.selected).toBe('failed')   // the first list with something in it
    expect(data.attention.total).toBe(1)
    expect(data.attention.rows.map((r) => r.uirId)).toEqual(['u1'])
    expect(data.attention.rows[0]).toMatchObject({ code: 'E1', uirRef: 'UIR-1', storeName: 'Store A' })
    // five head counts, ONE rows query (only the selected list is read), every one filtered on state
    const sendCalls = state.calls.filter((c) => c.table === 'uir_mcdo_sends')
    expect(sendCalls.filter((c) => c.head)).toHaveLength(5)
    expect(sendCalls.filter((c) => !c.head)).toHaveLength(1)
    expect(sendCalls.every((c) => c.filters.some((f) => f.startsWith('eq:state=')))).toBe(true)
  })

  it('Overview: the Store column is the McDo store the report is sent for (linked by detachment, not guard_uirs.store_id), a roving post shows its pick', async () => {
    // Live: guard_uirs.store_id is null on every list row; the link is mcdo_stores.detachment_id = guard_uirs.detachment_id.
    state.tables = {
      ...baseTables(),
      guard_uirs: [
        { id: 'u1', uir_ref: 'UIR-1', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd1', mcdo_store_id: null },
        { id: 'u2', uir_ref: 'UIR-2', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd2', mcdo_store_id: 'ms-pick' },
        { id: 'u3', uir_ref: 'UIR-3', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd2', mcdo_store_id: null },
        { id: 'u4', uir_ref: 'UIR-4', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd9', mcdo_store_id: null },
      ],
      mcdo_stores: [
        { id: 'ms-1', detachment_id: 'd1', store_code: '101', store_name: 'McDo Linked Store', region: 'NORTH', pc: 'A', rgm_name: 'R', closed_at: null },
        { id: 'ms-pick', detachment_id: 'd7', store_code: '202', store_name: 'McDo Picked Store', region: 'NORTH', pc: 'A', rgm_name: 'R', closed_at: null },
      ],
      mcdo_detachment_recon: [{ detachment_id: 'd2', classification: 'roving' }],
      mcdo_roving_stores: [{ detachment_id: 'd2', mcdo_store_id: 'ms-pick' }],
      uir_mcdo_sends: ['u1', 'u2', 'u3', 'u4'].map((id, i) => ({ uir_id: id, state: 'failed', incident_day: '2026-11-01', filed_at: `2026-11-01T01:0${i}:00Z`, last_error_code: 'E1' })),
    }
    const data = await loadOverviewPage({ canEdit: true, list: 'failed' })
    expect(data.attention.rows.map((r) => [r.uirId, r.storeName])).toEqual([
      ['u1', 'McDo Linked Store'],   // linked through the detachment
      ['u2', 'McDo Picked Store'],   // roving post: the report's pick
      ['u3', null],                  // roving post, no pick: the sender holds it, no store to show
      ['u4', null],                  // post with no McDo store at all
    ])
  })

  it('Overview: page 2 of a list reads .range(25, 49) and reports the exact total (rows past the first 25 are reachable)', async () => {
    state.tables = {
      ...baseTables(),
      guard_uirs: [],
      uir_mcdo_sends: Array.from({ length: 30 }, (_, i) => ({
        uir_id: `f${String(i).padStart(2, '0')}`, state: 'failed', incident_day: '2026-11-01', filed_at: `2026-11-01T01:${String(i).padStart(2, '0')}:00Z`, last_error_code: 'E1',
      })),
    }
    state.calls = []
    const data = await loadOverviewPage({ canEdit: true, list: 'failed', page: 2 })
    expect(state.calls.find((c) => c.table === 'uir_mcdo_sends' && !c.head)?.range).toEqual([25, 49])
    expect(data.attention).toMatchObject({ page: 2, pageSize: 25, total: 30 })
    expect(data.attention.rows.map((r) => r.uirId)).toEqual(['f25', 'f26', 'f27', 'f28', 'f29'])
  })

  it.each([[undefined, 25], ['abc', 25], ['7', 25], ['0', 25], ['-50', 25], ['50', 50], [100, 100], ['100', 100]])(
    'Overview: ?size=%s gives %s rows per page (an invalid size is the default 25, never an error or an unbounded read)', async (size, want) => {
      state.tables = {
        ...baseTables(),
        guard_uirs: [],
        uir_mcdo_sends: Array.from({ length: 120 }, (_, i) => ({
          uir_id: `f${String(i).padStart(3, '0')}`, state: 'failed', incident_day: '2026-11-01', filed_at: `2026-11-01T01:00:${String(i % 60).padStart(2, '0')}Z`, last_error_code: 'E1',
        })),
      }
      state.calls = []
      const data = await loadOverviewPage({ canEdit: true, list: 'failed', size })
      expect(data.attention.pageSize).toBe(want)
      expect(data.attention.rows).toHaveLength(want)
      expect(state.calls.find((c) => c.table === 'uir_mcdo_sends' && !c.head)?.range).toEqual([0, want - 1])
    },
  )

  it('Overview: the Uncertain list shows when the latest real attempt started and what McDo answered, from ONE attempts query (test sends ignored)', async () => {
    state.tables = {
      ...baseTables(),
      guard_uirs: [],
      uir_mcdo_sends: ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ uir_id: id, state: 'uncertain', incident_day: '2026-11-01', filed_at: `2026-11-01T01:0${i}:00Z` })),
      uir_mcdo_attempts: [
        { id: 'x2', uir_id: 'a', target: 'mcdo', outcome: 'uncertain', http_status: null, started_at: '2026-11-04T01:00:00Z' },
        { id: 'x1', uir_id: 'a', target: 'mcdo', outcome: 'uncertain', http_status: 503, started_at: '2026-11-05T01:00:00Z' },
        { id: 'x3', uir_id: 'a', target: 'test', outcome: 'sent', http_status: 200, started_at: '2026-11-06T01:00:00Z' },
        { id: 'x4', uir_id: 'b', target: 'mcdo', outcome: 'uncertain', http_status: null, started_at: '2026-11-05T02:00:00Z' },
        { id: 'x5', uir_id: 'c', target: 'mcdo', outcome: 'uncertain', http_status: 502, started_at: '2026-11-05T03:00:00Z' },
        { id: 'x6', uir_id: 'e', target: 'mcdo', outcome: 'uncertain', http_status: 400, started_at: '2026-11-05T04:00:00Z' },
      ],
    }
    state.calls = []
    const { attention } = await loadOverviewPage({ canEdit: true, list: 'uncertain' })
    // a 400 on this list is one we could not prove was refused (a proven refusal is Failed), and a missing status is not always a timeout
    expect(attention.rows.map((r) => [r.uirId, r.sentAt, r.reply, r.attemptId])).toEqual([
      ['a', '2026-11-05T01:00:00Z', 'Busy (503)', 'x1'],
      ['b', '2026-11-05T02:00:00Z', 'No reply', 'x4'],
      ['c', '2026-11-05T03:00:00Z', 'Server error (502)', 'x5'],
      ['d', null, null, null],
      ['e', '2026-11-05T04:00:00Z', 'Unclear answer (400)', 'x6'],
    ])
    expect(state.calls.filter((c) => c.table === 'uir_mcdo_attempts')).toHaveLength(1)
  })

  it('Overview: the Uncertain list shows the store the report was actually sent for (latest attempt snapshot, key matched by normalized title; no form definition needed); an attempt without it shows no store, the mapping is only for a report with no attempt; other lists keep the mapping', async () => {
    state.tables = {
      ...baseTables(),
      guard_uirs: [
        { id: 'a', uir_ref: 'UIR-1', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd1' },
        { id: 'b', uir_ref: 'UIR-2', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd1' },
        { id: 'c', uir_ref: 'UIR-4', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd1' },
      ],
      mcdo_stores: [{ id: 'ms-1', detachment_id: 'd1', store_code: '101', store_name: 'Store B (now)', region: 'NORTH', pc: 'A', rgm_name: 'R', closed_at: null }],
      uir_mcdo_sends: [
        { uir_id: 'a', state: 'uncertain', incident_day: '2026-11-01', filed_at: '2026-11-01T01:00:00Z' },
        { uir_id: 'b', state: 'uncertain', incident_day: '2026-11-01', filed_at: '2026-11-01T01:01:00Z' },
        { uir_id: 'c', state: 'uncertain', incident_day: '2026-11-01', filed_at: '2026-11-01T01:02:00Z' },
        { uir_id: 'f', state: 'failed', incident_day: '2026-11-01', filed_at: '2026-11-01T01:02:00Z' },
      ],
      uir_mcdo_attempts: [
        { id: 'x1', uir_id: 'a', target: 'mcdo', outcome: 'uncertain', http_status: null, started_at: '2026-11-05T01:00:00Z', payload: { ' store  NAME ': 'Store A (sent)' } },   // the sender's title differs from the canonical one only in case/spacing
        { id: 'x2', uir_id: 'b', target: 'mcdo', outcome: 'uncertain', http_status: null, started_at: '2026-11-05T01:00:00Z', payload: { 'OTHER QUESTION': 'x' } },   // snapshot without the store question
      ],
    }
    const { attention } = await loadOverviewPage({ canEdit: true, list: 'uncertain' })
    expect(attention.rows.map((r) => [r.uirId, r.storeName])).toEqual([['a', 'Store A (sent)'], ['b', null], ['c', 'Store B (now)']])   // b: sent, store unknown; c: never sent, the mapping
    state.tables.guard_uirs.push({ id: 'f', uir_ref: 'UIR-3', risk_category: 'red', incident_type: 'Theft', store_id: null, detachment_id: 'd1' })
    expect((await loadOverviewPage({ canEdit: true, list: 'failed' })).attention.rows.map((r) => r.storeName)).toEqual(['Store B (now)'])
  })

  it('Overview: a page past the end falls back to the last page instead of an empty table', async () => {
    state.tables = {
      ...baseTables(),
      guard_uirs: [],
      uir_mcdo_sends: [{ uir_id: 'd1', state: 'skipped_duplicate', incident_day: '2026-11-01', filed_at: '2026-11-01T01:00:00Z' }],
    }
    const data = await loadOverviewPage({ canEdit: false, list: 'duplicates', page: 9 })
    expect(data.attention).toMatchObject({ selected: 'duplicates', page: 1, total: 1 })
    expect(data.attention.rows.map((r) => r.uirId)).toEqual(['d1'])
  })

  it('Alerts: pages server-side with the exact total and labels each kind', async () => {
    state.tables = {
      admin_notifications: Array.from({ length: 27 }, (_, i) => ({ id: `a${i}`, type: i === 26 ? 'mcdo_form.stalled' : 'mcdo_form.form_changed', title: `T${i}`, created_at: '2026-11-10T00:00:00Z' })),
    }
    state.calls = []
    const data = await loadAlertsPage({ page: 2 })
    expect(state.calls.find((c) => c.table === 'admin_notifications')?.range).toEqual([25, 49])
    expect(data).toMatchObject({ page: 2, pageSize: 25, total: 27 })
    expect(data.alerts.map((a) => a.kind)).toEqual(['Form changed', 'Sending stalled'])
  })

  it('Alerts: a page past the end (PostgREST 416) shows the last page, not the error boundary', async () => {
    state.tables = {
      admin_notifications: Array.from({ length: 27 }, (_, i) => ({ id: `a${i}`, type: 'mcdo_form.form_changed', title: `T${i}`, created_at: '2026-11-10T00:00:00Z' })),
    }
    const data = await loadAlertsPage({ page: 3 })   // offset 50 > 27 alerts
    expect(data).toMatchObject({ page: 2, total: 27 })
    expect(data.alerts).toHaveLength(2)
  })

  it('Held: a page past the end (PostgREST 416) shows the last page instead of throwing "Held list unavailable"', async () => {
    state.tables = {
      mcdo_form_targets: [],
      guard_uirs: [],
      uir_mcdo_sends: Array.from({ length: 51 }, (_, i) => ({ uir_id: `h${String(i).padStart(2, '0')}`, state: 'held', hold_reasons: ['no_store_link'], filed_at: '2026-11-01T01:00:00Z' })),
    }
    const data = await loadHeld({ reason: 'no_store_link', page: '3' })   // offset 100 > 51 held
    expect(data).toMatchObject({ page: 2, total: 51, allCount: 51 })
    expect(data.rows).toHaveLength(1)
  })

  it('Tab counts: Held counts every held row (any lane); Overview badge is failed + uncertain + AI tidy-up failed', async () => {
    state.tables = {
      uir_mcdo_sends: [
        { uir_id: 'u1', state: 'failed' }, { uir_id: 'u2', state: 'uncertain' }, { uir_id: 'u3', state: 'skipped_duplicate' },
        { uir_id: 'u4', state: 'held', hold_reasons: ['ai_failed'] }, { uir_id: 'u5', state: 'held', hold_reasons: ['held_type'] },
      ],
    }
    expect(await loadTabCounts()).toEqual({ held: 2, attention: 3, franchise: 0 })
  })

  it('Tab counts: franchise is its own head count on skipped_franchise and never leaks into the Held badge', async () => {
    state.tables = {
      uir_mcdo_sends: [
        { uir_id: 'f1', state: 'skipped_franchise' }, { uir_id: 'f2', state: 'skipped_franchise' }, { uir_id: 'f3', state: 'skipped_franchise' },
        { uir_id: 'h1', state: 'held', hold_reasons: ['no_store_link'] },
      ],
    }
    state.calls = []
    state.sessionTables = []
    expect(await loadTabCounts()).toEqual({ held: 1, attention: 0, franchise: 3 })
    const franchiseCall = state.calls.find((c) => c.table === 'uir_mcdo_sends' && c.filters.includes('eq:state=skipped_franchise'))
    expect(franchiseCall).toMatchObject({ head: true })
    // one scope: the franchise number comes from the viewer's session (the list and export read the same rows), not the service role
    expect(state.sessionTables).toEqual(['uir_mcdo_sends'])
  })

  it('Settings: earlier imports with likely-duplicate links are listed newest first, those with none and the latest import itself are left out (#2398)', async () => {
    const summary = { eaglewatchRows: 10, matchedRows: 9, skippedAsDuplicate: 1, resolvedUncertain: 0, ours: 8, alreadyLinked: 0, ambiguous: 0, unmatched: 1, stale: 0, failed: 0, totalRows: 20, matchRatePct: 90 }
    const imp = (id: string, filename: string) => ({ id, filename, status: 'finished', finished_at: '2026-11-0' + id + 'T02:00:00Z', summary })
    const link = (importId: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: importId + '-' + i, import_id: importId, link_kind: 'duplicate_loose', linked_uir_id: 'u-' + importId + '-' + i }))
    state.tables = {
      ...baseTables(),
      mcdo_form_imports: [imp('4', 'latest.csv'), imp('3', 'empty.csv'), imp('2', 'older.csv'), imp('1', 'oldest.csv')],
      mcdo_form_import_rows: [...link('4', 2), ...link('2', 3), ...link('1', 1)],
    }
    const data = await loadSettingsPage({ canEdit: true })
    expect(data.latestImport?.id).toBe('4')
    expect(data.earlierLooseImports.map((e) => [e.id, e.looseLinks])).toEqual([['2', 3], ['1', 1]])
    expect(data.earlierLooseImports[0]).toMatchObject({ filename: 'older.csv', finishedAt: '2026-11-02T02:00:00Z' })
  })

  it('Settings: an earlier import with links is still listed when ten newer imports have none (the display limit applies after the link check)', async () => {
    // Catches: an undoable batch hidden forever because the import list was cut to ten before checking which imports still have links.
    const summary = { eaglewatchRows: 10, matchedRows: 9, skippedAsDuplicate: 1, resolvedUncertain: 0, ours: 8, alreadyLinked: 0, ambiguous: 0, unmatched: 1, stale: 0, failed: 0, totalRows: 20, matchRatePct: 90 }
    const imp = (n: number) => ({ id: 'i' + n, filename: `week-${n}.csv`, status: 'finished', finished_at: `2026-11-${String(n).padStart(2, '0')}T02:00:00Z`, summary })
    const link = (importId: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: importId + '-' + i, import_id: importId, link_kind: 'duplicate_loose', linked_uir_id: 'u-' + importId + '-' + i }))
    // newest first: i12 is the latest, i11..i2 are the ten newer link-less earlier imports, i1 is the eleventh earlier import and has links
    state.tables = {
      ...baseTables(),
      mcdo_form_imports: Array.from({ length: 12 }, (_, k) => imp(12 - k)),
      mcdo_form_import_rows: link('i1', 2),
    }
    state.calls = []
    const data = await loadSettingsPage({ canEdit: true })
    expect(data.latestImport?.id).toBe('i12')
    expect(data.earlierLooseImports.map((e) => [e.id, e.looseLinks])).toEqual([['i1', 2]])
    // Catches (#199): one head count per earlier import on every Settings load, growing with the import history. The links are read once.
    const rowReads = state.calls.filter((c) => c.table === 'mcdo_form_import_rows')
    expect(rowReads.filter((c) => c.head && c.filters.some((f) => f.startsWith('eq:import_id=') && f !== 'eq:import_id=i12'))).toEqual([])
    expect(rowReads.filter((c) => c.filters.includes('eq:link_kind=duplicate_loose') && !c.filters.some((f) => f.startsWith('eq:import_id=')))).toHaveLength(1)
  })

  it('Settings: loads no lists and no alerts', async () => {
    state.tables = { ...baseTables() }
    state.calls = []
    const data = await loadSettingsPage({ canEdit: true })
    expect(data.settings.mappingVersion).toBe(3)   // read from mcdo_mapping_state
    expect(state.calls.some((c) => c.table === 'uir_mcdo_sends' || c.table === 'admin_notifications')).toBe(false)
  })
})
