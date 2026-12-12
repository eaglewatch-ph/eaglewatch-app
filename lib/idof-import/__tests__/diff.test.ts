import { describe, it, expect } from 'vitest'
import { buildImportPlan } from '../diff'
import type { ExistingIdofEntry, LineItem, SiteResolution } from '../types'

function item(o: Partial<LineItem> = {}): LineItem {
  return {
    rowRef: 'abc123:1:day', line: 5, site: 'Site A', shift: 'day',
    requestType: 'increase', postType: 'permanent', postAssignment: 'General',
    startDate: '2022-03-01', endDate: null, hoursPerDay: 12,
    counts: { mon: 2, tue: 2, wed: 2, thu: 2, fri: 2, sat: 2, sun: 2 },
    idofNumber: 'CN-1', idofType: 'email', remarks: null,
    reportedBy: 'SO X', reportedDate: '2022-02-25', receivedBy: 'AA', receivedDate: '2022-02-26',
    informed: true, flags: [],
    ...o,
  }
}
function entry(o: Partial<ExistingIdofEntry> = {}): ExistingIdofEntry {
  return {
    id: 'e1', detachment_id: 'd1', request_type: 'increase', shift: 'day',
    post_type: 'permanent', start_date: '2024-05-01', end_date: null, hours_per_day: '12.00',
    mon_ds_count: 2, tue_ds_count: 2, wed_ds_count: 2, thu_ds_count: 2,
    fri_ds_count: 2, sat_ds_count: 2, sun_ds_count: 2,
    mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0,
    fri_ns_count: 0, sat_ns_count: 0, sun_ns_count: 0,
    idof_number: null, idof_type: null, remarks: null,
    reported_by: null, reported_date: null, received_by: null, received_date: null,
    accounting_informed_at: null, import_row_ref: null,
    ...o,
  }
}
const RESOLVED: Record<string, SiteResolution> = {
  'Site A': { kind: 'resolved', detachmentId: 'd1', detachmentName: 'Site A', via: 'exact' },
}

describe('buildImportPlan', () => {
  it('routes clean pre-2024 items to backfill with a synthetic cap', () => {
    const plan = buildImportPlan([item()], RESOLVED, [])
    expect(plan.backfill).toHaveLength(1)
    expect(plan.backfill[0]).toMatchObject({
      detachmentId: 'd1', startDate: '2022-03-01',
      endDate: '2023-12-31', syntheticEndDate: true, flagReason: null,
    })
  })

  it('keeps a real sheet end date (no synthetic flag)', () => {
    const plan = buildImportPlan([item({ endDate: '2022-06-30' })], RESOLVED, [])
    expect(plan.backfill[0]).toMatchObject({ endDate: '2022-06-30', syntheticEndDate: false })
  })

  it('caps an end date that precedes the start date and flags it', () => {
    const plan = buildImportPlan([item({ endDate: '2021-01-01' })], RESOLVED, [])
    expect(plan.incomplete).toHaveLength(1)
    expect(plan.incomplete[0].endDate).toBe('2023-12-31')
    expect(plan.incomplete[0].flagReason).toContain('end date')
  })

  it('caps a real sheet end date that runs past the 2023-12-31 backfill cap and flags it', () => {
    // Pre-2024-start row whose sheet end date is 2024+: it must be capped so the
    // backfilled row stays invisible to live 2024+ authorized-headcount math.
    const plan = buildImportPlan([item({ startDate: '2022-03-01', endDate: '2024-06-30' })], RESOLVED, [])
    expect(plan.backfill).toHaveLength(0)
    expect(plan.incomplete).toHaveLength(1)
    expect(plan.incomplete[0]).toMatchObject({ endDate: '2023-12-31', syntheticEndDate: true })
    expect(plan.incomplete[0].flagReason).toContain('2024+')
  })

  it('routes flagged pre-2024 items to incomplete; dateless items get the cap date', () => {
    const plan = buildImportPlan([item({ startDate: null, flags: ['no parseable start/reported/encoded date in sheet'] })], RESOLVED, [])
    expect(plan.incomplete).toHaveLength(1)
    expect(plan.incomplete[0]).toMatchObject({ startDate: '2023-12-31', endDate: '2023-12-31', syntheticEndDate: true })
    expect(plan.incomplete[0].flagReason).toContain('no parseable')
  })

  it('matches a 2024+ item to the app entry by exact date and builds an empty-only patch', () => {
    const plan = buildImportPlan(
      [item({ startDate: '2024-05-01' })],
      RESOLVED,
      [entry({ remarks: 'already has remarks' })],
    )
    expect(plan.enrich).toHaveLength(1)
    expect(plan.enrich[0].entryId).toBe('e1')
    expect(plan.enrich[0].patch).toEqual({
      reported_by: 'SO X', reported_date: '2022-02-25',
      received_by: 'AA', received_date: '2022-02-26',
      accounting_informed_at: '2022-02-26', // informed ✔ -> received date
      idof_number: 'CN-1', idof_type: 'email',
      // remarks NOT included — app value non-empty
    })
  })

  it('matches within ±3 days when exact fails; ambiguous when 2 candidates', () => {
    const near = buildImportPlan([item({ startDate: '2024-05-03' })], RESOLVED, [entry()])
    expect(near.enrich).toHaveLength(1)

    const ambiguous = buildImportPlan(
      [item({ startDate: '2024-05-03' })],
      RESOLVED,
      [entry({ id: 'e1', start_date: '2024-05-01' }), entry({ id: 'e2', start_date: '2024-05-05' })],
    )
    expect(ambiguous.disagree).toHaveLength(1)
    expect(ambiguous.disagree[0].kind).toBe('ambiguous_match')
  })

  it('reports value mismatches side-by-side (counts / post_type / end_date / hours)', () => {
    const plan = buildImportPlan(
      [item({ startDate: '2024-05-01', postType: 'temporary', endDate: '2024-06-30' })],
      RESOLVED,
      [entry()],
    )
    expect(plan.disagree).toHaveLength(1)
    const d = plan.disagree[0]
    expect(d.kind).toBe('value_mismatch')
    expect(d.entryId).toBe('e1')
    const fields = d.diffs.map((x) => x.field)
    expect(fields).toContain('post_type')
    expect(fields).toContain('end_date')
  })

  it('reports 2024+ items with no app candidate as no_app_match (never creates)', () => {
    const plan = buildImportPlan([item({ startDate: '2025-01-01' })], RESOLVED, [])
    expect(plan.disagree).toHaveLength(1)
    expect(plan.disagree[0].kind).toBe('no_app_match')
    expect(plan.backfill).toHaveLength(0)
  })

  it('skips items whose rowRef already exists in the DB', () => {
    const plan = buildImportPlan(
      [item()],
      RESOLVED,
      [entry({ import_row_ref: 'abc123:1:day' })],
    )
    expect(plan.skipped).toHaveLength(1)
    expect(plan.backfill).toHaveLength(0)
  })

  it('groups unresolved sites into unmatched with their candidates', () => {
    const plan = buildImportPlan(
      [item({ site: 'Mystery', rowRef: 'x:1:day' }), item({ site: 'Mystery', rowRef: 'y:1:day', line: 6 })],
      { Mystery: { kind: 'unresolved', candidates: [{ id: 'd9', name: 'Mystery Annex', status: 'terminated', score: 70, band: 'medium' }] } },
      [],
    )
    expect(plan.unmatched).toHaveLength(1)
    expect(plan.unmatched[0]).toMatchObject({ site: 'Mystery', itemCount: 2, lines: [5, 6] })
  })

  it('tracks the latest sheet date (endDate ?? startDate) per unmatched site', () => {
    const plan = buildImportPlan(
      [
        item({ site: 'Mystery', rowRef: 'x:1:day', startDate: '2022-01-03', endDate: null }),
        item({ site: 'Mystery', rowRef: 'y:1:day', line: 6, startDate: '2023-05-01', endDate: '2024-02-29' }),
        item({ site: 'Dateless', rowRef: 'z:1:day', line: 7, startDate: null, endDate: null }),
      ],
      { Mystery: { kind: 'unresolved', candidates: [] }, Dateless: { kind: 'unresolved', candidates: [] } },
      [],
    )
    expect(plan.unmatched.find((u) => u.site === 'Mystery')?.latestSheetDate).toBe('2024-02-29')
    expect(plan.unmatched.find((u) => u.site === 'Dateless')?.latestSheetDate).toBeNull()
  })

  it('routes a second item claiming an already-claimed entry to ambiguous', () => {
    const plan = buildImportPlan(
      [item({ startDate: '2024-05-01', rowRef: 'a:1:day' }), item({ startDate: '2024-05-01', rowRef: 'b:1:day' })],
      RESOLVED,
      [entry()],
    )
    expect(plan.enrich).toHaveLength(1)
    expect(plan.disagree.filter((d) => d.kind === 'ambiguous_match')).toHaveLength(1)
  })

  it('buckets partition all line items exactly', () => {
    const plan = buildImportPlan(
      [item(), item({ startDate: '2024-05-01', rowRef: 'z:1:day' }), item({ site: 'Mystery', rowRef: 'm:1:day' })],
      { ...RESOLVED, Mystery: { kind: 'unresolved', candidates: [] } },
      [entry()],
    )
    const bucketed =
      plan.backfill.length + plan.incomplete.length + plan.enrich.length +
      plan.disagree.length + plan.skipped.length +
      plan.unmatched.reduce((s, u) => s + u.itemCount, 0)
    expect(bucketed).toBe(plan.totals.lineItems)
  })
})
