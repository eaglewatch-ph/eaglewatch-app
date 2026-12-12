import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser, getMyProfile } from '@/lib/auth'
import IdofEntryForm from '../IdofEntryForm'
import { createIdof } from '../actions'
import { reportToIdofRow } from '@/lib/augmentation/ledger-mapping'
import { sanitizeNextPath } from '@/lib/safe-redirect'
import { getProposal, loadEditorContext } from '@/lib/post-proposals/read'
import { evaluateGate } from '@/lib/post-proposals/gate'
import type { Proposal, Weekday } from '@/lib/post-proposals/types'
import type { IdofEntry, IdofShift } from '@/types/master-lists'
import { loadPreviewData } from '../load-preview-data'
import { loadPaperTrailSuggestions } from '../load-paper-trail-suggestions'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { buildDqPrefill } from '@/lib/idof/dq-prefill'
import { getEmployeeById } from '@/lib/employee-search'
import { loadPaperworkPrefill } from '../load-paperwork-prefill'
import { buildDuplicatePrefill } from '../build-duplicate-prefill'

export const metadata = { title: 'New Authorized Manhour' }

// Weekday -> the matching IdofEntry DOW column, one map per shift. Keys are
// literal `keyof IdofEntry` so the assignment below stays type-checked
// without an `as any` on the field name itself.
const DOW_DS_COLUMN: Record<Weekday, keyof IdofEntry> = {
  monday: 'mon_ds_count', tuesday: 'tue_ds_count', wednesday: 'wed_ds_count',
  thursday: 'thu_ds_count', friday: 'fri_ds_count', saturday: 'sat_ds_count', sunday: 'sun_ds_count',
}
const DOW_NS_COLUMN: Record<Weekday, keyof IdofEntry> = {
  monday: 'mon_ns_count', tuesday: 'tue_ns_count', wednesday: 'wed_ns_count',
  thursday: 'thu_ns_count', friday: 'fri_ns_count', saturday: 'sat_ns_count', sunday: 'sun_ns_count',
}

/**
 * Build the `defaultValues` for a NEW, independent PERMANENT IDOF line that
 * tops up the ledger to cover a `?fromProposal=` post proposal's gate-raised
 * cells. Reuses `evaluateGate` (the same math the review panel's
 * ReconciliationCounter reads) rather than re-deriving the delta.
 *
 * Picks the FIRST cell (in evaluateGate's DS-then-NS, Mon..Sun iteration
 * order) whose permanent count the proposal raises, and fills in every
 * weekday's delta (`max(0, after - authorized)`) for that shift only — the
 * other shift's seven count fields are left unset (the form defaults them to
 * 0). Returns undefined when the proposal has no raised cell at all (a
 * cosmetic-only or decrease proposal), so the caller can fall back to no
 * prefill rather than opening an empty-looking "increase" IDOF.
 */
function buildProposalPrefill(proposal: Proposal, live: EditorContextLive, idofs: EditorContextIdofs, todayStr: string): Partial<IdofEntry> | undefined {
  const gate = evaluateGate({ live, items: proposal.items, idofs, todayStr, idofLinked: false })
  const raisedCell = gate.cells.find((c) => c.raised)
  if (!raisedCell) return undefined

  const shift: IdofShift = raisedCell.shift === 'DS' ? 'day' : 'night'
  const columnFor = raisedCell.shift === 'DS' ? DOW_DS_COLUMN : DOW_NS_COLUMN
  const prefill: Partial<IdofEntry> = {
    request_type: 'increase',
    post_type: 'permanent',
    shift,
    start_date: todayStr,
    post_assignment: 'General',
    remarks: `Filed for post proposal ${proposal.id}`,
  }
  for (const cell of gate.cells) {
    if (cell.shift !== raisedCell.shift) continue
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prefill as any)[columnFor[cell.dow]] = Math.max(0, cell.after - cell.authorized)
  }
  return prefill
}

// Narrow aliases — evaluateGate's `live`/`idofs` params, spelled out so
// buildProposalPrefill doesn't need to import EditorContext just to name
// two of its fields.
type EditorContextLive = Parameters<typeof evaluateGate>[0]['live']
type EditorContextIdofs = Parameters<typeof evaluateGate>[0]['idofs']


// Raw shape of the `augmentation_reports` row fetched for the
// `?fromAugmentation=` prefill — only the columns `reportToIdofRow` needs
// plus the disambiguated `augmenting_guard` embed (the table has THREE FKs
// to employees: submitted_by is auth.users not employees, but
// augmenting_guard_id / covered_guard_id / supervisor_id all point at
// employees — so the embed must be qualified, see CLAUDE.md #4-adjacent
// PostgREST trap and lib/augmentation/closeout-data.ts for precedent).
interface AugmentationReportForPrefill {
  id: string
  detachment_id: string
  submitted_by: string
  report_date: string
  end_date: string | null
  shift: 'day' | 'night'
  hours: number | null
  guards_count: number
  report_kind: 'augmentation' | 'temporary_reduction'
  augmenting_guard: { full_name: string } | null
  tenant_name: string | null
}

/** Build the `defaultValues` for a NEW, independent PERMANENT IDOF line
 *  converted from a temporary augmentation report. Reuses the DOW-grid
 *  mapping (reportToIdofRow) so the shift/day-of-week granularity matches
 *  the report exactly, then overrides the fields that make this a
 *  permanent, open-ended, non-report-owned line. */
function buildConversionPrefill(report: AugmentationReportForPrefill): Partial<IdofEntry> {
  const guardName = report.augmenting_guard?.full_name ?? 'guard'
  const today = getRequestTodayPHT()
  const mapped = reportToIdofRow({
    id: report.id,
    detachment_id: report.detachment_id,
    submitted_by: report.submitted_by,
    report_date: report.report_date,
    end_date: report.end_date ?? report.report_date,
    shift: report.shift,
    hours: report.hours,
    guards_count: report.guards_count,
    report_kind: report.report_kind,
    augmenting_guard_name: guardName,
    reason: '',
    tenant_name: report.tenant_name,
  }) as Record<string, unknown>

  return {
    post_assignment: mapped.post_assignment as string,
    shift: mapped.shift as IdofShift,
    hours_per_day: mapped.hours_per_day as number,
    // Full 7-day DS/NS grid — do NOT flatten to a single count.
    mon_ds_count: mapped.mon_ds_count as number,
    tue_ds_count: mapped.tue_ds_count as number,
    wed_ds_count: mapped.wed_ds_count as number,
    thu_ds_count: mapped.thu_ds_count as number,
    fri_ds_count: mapped.fri_ds_count as number,
    sat_ds_count: mapped.sat_ds_count as number,
    sun_ds_count: mapped.sun_ds_count as number,
    mon_ns_count: mapped.mon_ns_count as number,
    tue_ns_count: mapped.tue_ns_count as number,
    wed_ns_count: mapped.wed_ns_count as number,
    thu_ns_count: mapped.thu_ns_count as number,
    fri_ns_count: mapped.fri_ns_count as number,
    sat_ns_count: mapped.sat_ns_count as number,
    sun_ns_count: mapped.sun_ns_count as number,
    // ── Overrides that make this a PERMANENT, independent line ──────────
    post_type: 'permanent',
    request_type: 'increase',
    start_date: today, // permanent line starts today, not the augmentation's original start
    // end_date deliberately omitted — permanent lines are open-ended.
    // augmentation_report_id / import_source / created_by deliberately
    // omitted — this is a NEW, independently-owned row (not report-owned /
    // read-only). created_by isn't a defaultValues field the form submits
    // anyway, and leaving augmentation_report_id unset keeps IdofEntryForm's
    // isReportOwned fieldset disabled-check false.
    remarks: `Converted from augmentation report (${guardName}) on ${today}`,
  }
}

export default async function NewIdofPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ duplicate?: string; fromIdof?: string; fromAugmentation?: string; fromProposal?: string; fromDq?: string; shift?: string; req?: string; hours?: string; start?: string; next?: string; ds?: string; ns?: string }>
}) {
  await requireAdmin()
  const { id } = await params
  const { duplicate, fromIdof, fromAugmentation: rawAugmentation, fromProposal: rawProposal, fromDq: rawDq, shift, req, hours, start, next, ds, ns } = await searchParams
  // "Save and add another" (?fromIdof=) carries the last entry's paperwork ONLY — it is
  // never combined with an augmentation / proposal / data-quality prefill source, so
  // those params are ignored (and their reads skipped) when it is present.
  const fromAugmentation = fromIdof ? undefined : rawAugmentation
  const fromProposal = fromIdof ? undefined : rawProposal
  const fromDq = fromIdof ? undefined : rawDq
  const supabase = await createClient()

  // Parallelize auth + detachment fetch + (optional) augmentation-report
  // fetch for the conversion prefill + (optional) proposal/editor-context
  // fetch for the post-proposal prefill.
  const [
    user,
    { data: detachment, error: detachmentErr },
    reportResult,
    proposal,
    editorContext,
    paperTrail,
    myProfile,
    paperwork,
  ] = await Promise.all([
    getAuthUser(),
    supabase.from('detachments').select('name, status').eq('id', id).maybeSingle(),
    fromAugmentation
      ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any)
          .from('augmentation_reports')
          .select(
            'id, detachment_id, submitted_by, report_date, end_date, shift, hours, guards_count, report_kind, tenant_name, ' +
            'augmenting_guard:employees!augmenting_guard_id(full_name)',
          )
          .eq('id', fromAugmentation)
          .maybeSingle()
      : Promise.resolve(null),
    fromProposal ? getProposal(fromProposal) : Promise.resolve(null),
    // loadEditorContext throws if the detachment is missing — it can't be,
    // since we already validated `id` above, but wrap defensively anyway so
    // a raced/deleted detachment degrades to "no prefill" rather than a
    // hard 500 on what is otherwise a normal page load.
    fromProposal
      ? loadEditorContext(id).catch((e) => {
          console.error('[idof-new] loadEditorContext failed for fromProposal prefill', {
            id, fromProposal, error: e,
          })
          return null
        })
      : Promise.resolve(null),
    // Chips for Reported by / Received by (degrades to empty lists, never throws)
    // and the signed-in admin's name for the "Me" chip — both ride the same
    // round trip as the reads above.
    loadPaperTrailSuggestions(id),
    getMyProfile(),
    loadPaperworkPrefill(supabase, id, fromIdof),
  ])
  if (detachmentErr) {
    console.error('[idof-new] detachment load failed', {
      id,
      code: detachmentErr.code, message: detachmentErr.message, details: detachmentErr.details,
    })
    throw new Error(`Failed to load detachment ${id}: ${detachmentErr.message}`)
  }
  if (!detachment) notFound()

  // Build the conversion prefill defensively — a report that doesn't exist,
  // belongs to a different detachment, or isn't an augmentation (temporary
  // reductions have no sensible "permanent increase" conversion) simply
  // means no prefill, not a hard failure.
  let prefill: Partial<IdofEntry> | undefined
  let isDuplicate = false
  let prefillSource: 'augmentation' | 'proposal' | 'dq' | null = null
  let reportedByLabel: string | undefined
  if (paperwork) {
    prefill = paperwork
    if (paperwork.reported_by_employee_id) {
      reportedByLabel = (await getEmployeeById(paperwork.reported_by_employee_id))?.full_name ?? undefined
    }
  } else if (fromAugmentation && reportResult) {
    if (reportResult.error) {
      console.error('[idof-new] augmentation report load failed', {
        fromAugmentation,
        code: reportResult.error.code, message: reportResult.error.message,
      })
    }
    const report = reportResult.data as unknown as AugmentationReportForPrefill | null
    if (report && report.detachment_id === id && report.report_kind === 'augmentation') {
      prefill = buildConversionPrefill(report)
      prefillSource = 'augmentation'
    }
  } else if (fromProposal && proposal && editorContext) {
    // Same defensiveness as the augmentation branch: a proposal id that
    // doesn't exist, belongs to another detachment, or has no cell the
    // proposal actually raises (cosmetic-only / decrease-only proposals)
    // simply means no prefill.
    if (proposal.detachment_id === id) {
      const built = buildProposalPrefill(proposal, editorContext.live, editorContext.idofs, getRequestTodayPHT())
      if (built) {
        prefill = built
        prefillSource = 'proposal'
      }
    }
  } else if (fromDq === '1') {
    // Store-shifts Data-quality Fix dialog ("File an IDOF"). Params are
    // untrusted URL input — buildDqPrefill validates each and never throws.
    const built = buildDqPrefill({ shift, req, hours, start, ds, ns })
    if (built) {
      prefill = built
      prefillSource = 'dq'
    }
  }

  // Duplicate (?duplicate=<idofId>): an unsaved copy of one of THIS store's lines. A report-owned or missing source simply means a blank form.
  if (duplicate && !prefill && !fromIdof) {
    const { data: src } = await supabase.from('idof_entries').select('*').eq('id', duplicate).eq('detachment_id', id).maybeSingle()
    const built = src ? buildDuplicatePrefill(src as Record<string, unknown>, getRequestTodayPHT()) : null
    if (built) { prefill = built; isDuplicate = true }
  }

  // `next` carries the admin back to where they came from after Save.
  // Re-validated (never trusted raw) via sanitizeNextPath; a deep link that
  // arrived via `?fromProposal=` defaults to the detachment's Posts page
  // even with no explicit `?next=`, since that's always where the "File
  // IDOF" link was clicked from.
  const nextPath = sanitizeNextPath(next)
    ?? (fromProposal ? `/dashboard/admin/clients/detachments/${id}/posts` : null)

  // Live posts + IDOF ledger for the before-save preview (Task 10). The
  // `?fromProposal=` branch already loaded both via loadEditorContext above
  // (editorContext.live / .idofs) — reuse them instead of reading twice;
  // otherwise (the common "New Authorized Manhour" entry point, or a
  // failed editorContext load) fetch the lighter two-query version. Either
  // path degrades to an empty preview on a failed read, never a blocked page.
  const previewData = editorContext
    ? { live: editorContext.live, ledger: editorContext.idofs, failed: false }
    : await loadPreviewData(id)

  return (
    <div className="p-6">
      <BreadcrumbName value={id} label={(detachment as { name: string }).name} />
      <h1 className="text-xl font-bold text-gray-900 mb-6">
        {prefillSource === 'augmentation' && 'New Authorized Manhour (from augmentation report)'}
        {prefillSource === 'proposal' && 'New Authorized Manhour (from post proposal)'}
        {prefillSource === 'dq' && 'New Authorized Manhour (from store-shifts data quality)'}
        {!prefillSource && 'New Authorized Manhour'}
        {isDuplicate && ' (copy of an existing line, not saved yet)'}
        {paperwork && ' (same paperwork as the last one)'}
      </h1>
      <IdofEntryForm
        key={fromIdof ?? 'blank'}
        action={createIdof.bind(null, id)}
        detachmentId={id}
        detachmentName={(detachment as { name: string }).name}
        storeStatus={(detachment as { status?: string }).status ?? null}
        defaultValues={prefill}
        reportedByLabel={reportedByLabel}
        livePosts={previewData.live}
        ledger={previewData.ledger}
        previewFailed={previewData.failed}
        todayStr={getRequestTodayPHT()}
        userId={user!.id}
        nextPath={nextPath}
        reporterSuggestions={paperTrail.reporters}
        receiverSuggestions={paperTrail.receivers}
        currentUserName={myProfile?.full_name ?? null}
      />
    </div>
  )
}
