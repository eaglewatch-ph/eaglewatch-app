import { daysBetween } from './dates'
import { CAP_DATE, DOW, ENRICH_FIELDS } from './types'
import type {
  BackfillItem, DisagreementItem, EnrichField, EnrichItem, ExistingIdofEntry,
  IdofImportPlan, LineItem, SiteResolution, SkippedItem, UnmatchedItem,
} from './types'

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || String(v).trim() === ''
}

function sheetValueFor(item: LineItem, f: EnrichField): string | null {
  switch (f) {
    case 'reported_by': return item.reportedBy
    case 'reported_date': return item.reportedDate
    case 'received_by': return item.receivedBy
    case 'received_date': return item.receivedDate
    case 'accounting_informed_at':
      // Sheet cell is a checkmark, not a date — stamp with the nearest known date.
      return item.informed ? (item.receivedDate ?? item.reportedDate) : null
    case 'idof_number': return item.idofNumber
    case 'idof_type': return item.idofType
    case 'remarks': return item.remarks
  }
}

function entryCounts(e: ExistingIdofEntry, shift: 'day' | 'night'): number[] {
  return shift === 'day'
    ? [e.mon_ds_count, e.tue_ds_count, e.wed_ds_count, e.thu_ds_count, e.fri_ds_count, e.sat_ds_count, e.sun_ds_count]
    : [e.mon_ns_count, e.tue_ns_count, e.wed_ns_count, e.thu_ns_count, e.fri_ns_count, e.sat_ns_count, e.sun_ns_count]
}

function compare(item: LineItem, e: ExistingIdofEntry): { field: string; sheet: string; app: string }[] {
  const diffs: { field: string; sheet: string; app: string }[] = []
  const sheetCounts = DOW.map((d) => item.counts[d])
  const appCounts = entryCounts(e, item.shift)
  if (sheetCounts.join('/') !== appCounts.join('/'))
    diffs.push({ field: 'counts (mon..sun)', sheet: sheetCounts.join('/'), app: appCounts.join('/') })
  if (item.postType !== e.post_type)
    diffs.push({ field: 'post_type', sheet: item.postType, app: e.post_type })
  if ((item.endDate ?? '') !== (e.end_date ?? ''))
    diffs.push({ field: 'end_date', sheet: item.endDate ?? '—', app: e.end_date ?? '—' })
  if (item.hoursPerDay !== Number(e.hours_per_day))
    diffs.push({ field: 'hours_per_day', sheet: String(item.hoursPerDay), app: String(Number(e.hours_per_day)) })
  return diffs
}

export function buildImportPlan(
  items: LineItem[],
  resolutions: Record<string, SiteResolution>,
  existing: ExistingIdofEntry[],
): IdofImportPlan {
  const plan: IdofImportPlan = {
    backfill: [], incomplete: [], enrich: [], disagree: [], unmatched: [], skipped: [],
    totals: { csvRows: new Set(items.map((i) => `${i.line}`)).size, lineItems: items.length },
  }

  const byRef = new Map(existing.filter((e) => e.import_row_ref).map((e) => [e.import_row_ref as string, e]))
  const byKey = new Map<string, ExistingIdofEntry[]>()
  for (const e of existing) {
    const k = `${e.detachment_id}|${e.request_type}|${e.shift}`
    byKey.set(k, [...(byKey.get(k) ?? []), e])
  }
  const unmatchedBySite = new Map<string, UnmatchedItem>()
  const claimedEntryIds = new Set<string>()

  for (const item of items) {
    // Bucket 6 — already imported/enriched in a previous run.
    const already = byRef.get(item.rowRef)
    if (already) {
      plan.skipped.push({ rowRef: item.rowRef, line: item.line, site: item.site, entryId: already.id } as SkippedItem)
      continue
    }

    // Bucket 5 — site unresolved.
    const res = resolutions[item.site]
    if (!res || res.kind === 'unresolved') {
      const u = unmatchedBySite.get(item.site) ?? {
        site: item.site, lines: [], itemCount: 0, candidates: res?.candidates ?? [], latestSheetDate: null,
      }
      u.lines = [...new Set([...u.lines, item.line])]
      u.itemCount++
      const d = item.endDate ?? item.startDate
      if (d && (!u.latestSheetDate || d > u.latestSheetDate)) u.latestSheetDate = d
      unmatchedBySite.set(item.site, u)
      continue
    }

    const { detachmentId, detachmentName } = res
    const flags = [...item.flags]
    const startDate = item.startDate ?? CAP_DATE // dateless -> cap date (already flagged)
    const isBackfillYears = startDate <= CAP_DATE

    if (isBackfillYears) {
      // Buckets 1/4 — create, history-only via the end-date cap.
      let endDate = item.endDate
      if (endDate && endDate < startDate) {
        flags.push(`end date ${endDate} precedes start date in sheet — capped at ${CAP_DATE}`)
        endDate = null
      }
      if (endDate && endDate > CAP_DATE) {
        // Pre-2024-start row with a 2024+ sheet end date: cap it so the backfilled
        // row stays invisible to live 2024+ authorized-headcount math (authorizedGdsForDate
        // filters on end_date). syntheticEndDate=true so PR2 hides the date.
        flags.push(`end date ${endDate} is 2024+ but this row's start date is pre-2024 — capped at ${CAP_DATE}`)
        endDate = null
      }
      const b: BackfillItem = {
        item, detachmentId, detachmentName, startDate,
        endDate: endDate ?? CAP_DATE,
        syntheticEndDate: endDate == null,
        flagReason: flags.length ? flags.join('; ') : null,
      }
      ;(b.flagReason ? plan.incomplete : plan.backfill).push(b)
      continue
    }

    // 2024+ — diff against app entries; the app is source of truth, never create.
    // NOTE: candidates are NOT pre-filtered by claimedEntryIds — an item whose
    // best match was already claimed by an earlier item is itself an
    // ambiguous_match (two sheet items competing for one app entry), not a
    // no_app_match (which would hide the real conflict).
    const candidates = byKey.get(`${detachmentId}|${item.requestType}|${item.shift}`) ?? []
    const exact = candidates.filter((e) => e.start_date === item.startDate)
    let match: ExistingIdofEntry | null = null
    let ambiguous = false
    if (exact.length === 1) match = exact[0]
    else if (exact.length > 1) ambiguous = true
    else {
      const near = candidates.filter((e) => Math.abs(daysBetween(e.start_date, item.startDate as string)) <= 3)
      if (near.length === 1) match = near[0]
      else if (near.length > 1) ambiguous = true
    }
    if (!ambiguous && match && claimedEntryIds.has(match.id)) ambiguous = true

    if (ambiguous) {
      plan.disagree.push({
        item, detachmentId, detachmentName, entryId: null, kind: 'ambiguous_match',
        diffs: [{ field: 'start_date', sheet: item.startDate ?? '—', app: 'multiple candidates within ±3 days' }],
      } as DisagreementItem)
      continue
    }
    if (!match) {
      plan.disagree.push({
        item, detachmentId, detachmentName, entryId: null, kind: 'no_app_match',
        diffs: [{ field: 'entry', sheet: `${item.requestType} ${item.shift} @ ${item.startDate}`, app: 'no entry found' }],
      } as DisagreementItem)
      continue
    }

    const diffs = compare(item, match)
    if (diffs.length > 0) {
      claimedEntryIds.add(match.id)
      plan.disagree.push({ item, detachmentId, detachmentName, entryId: match.id, kind: 'value_mismatch', diffs })
      continue
    }

    // Bucket 2 — agreement; enrichment patch fills EMPTY app fields only.
    claimedEntryIds.add(match.id)
    const patch: Partial<Record<EnrichField, string>> = {}
    for (const f of ENRICH_FIELDS) {
      const sheetVal = sheetValueFor(item, f)
      if (sheetVal !== null && sheetVal !== '' && isEmpty(match[f]))
        patch[f] = sheetVal
    }
    const e: EnrichItem = {
      item, entryId: match.id, detachmentId, detachmentName,
      patch, fields: Object.keys(patch) as EnrichField[],
    }
    plan.enrich.push(e)
  }

  plan.unmatched = [...unmatchedBySite.values()]
  return plan
}
