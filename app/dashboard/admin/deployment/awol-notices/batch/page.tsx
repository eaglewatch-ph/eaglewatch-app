// app/dashboard/admin/deployment/awol-notices/batch/page.tsx
import { cn } from '@/lib/utils'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createAdminClient } from '@/lib/supabase/admin'
import { computeWhoIsDue } from '@/lib/awol/batch-due'
import { getCurrentBatch, loadDueItems } from '@/lib/awol/batch-queries'
import { getMondayOfWeek } from '@/lib/awol/batch-due'
import { getPendingRbtdsForGuards } from '@/lib/movements/links'
import { countQueuedRiders } from '@/lib/awol/returned-queue-server'
import { BatchClient } from './BatchClient'
import { BatchWarningAlert } from './BatchWarningAlert'
import { PastBatchesStrip, type PastBatchRow } from './PastBatchesStrip'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

export const metadata = { title: 'AWOL Notices — Batch' }

function BatchHeading() {
  return (
    <PageHeading
      className="mb-6"
      title="AWOL notices — Weekly batch"
      caption="Letters due this week: generate them, approve the batch, print, then enter the post office receipt numbers."
    />
  )
}

/** A read error, or an error-less status 0 reply (it never reached the server: same contract as lib/supabase/chunked-in.ts), is a failed read. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function readRows(query: PromiseLike<any>): Promise<any[]> {
  const { data, error, status } = await query
  if (error) throw error
  if (status === 0) throw new Error('Request never reached the server')
  return data ?? []
}

export default async function AwolBatchPage() {
  // Batch actions gate on requireAdminSectionEdit('deployment'); the controls follow it.
  // awol-notices/layout.tsx guarantees an admin, so the bare form is the right narrowing.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  const weekOf = getMondayOfWeek(getRequestTodayPHT())
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = createAdminClient()

  // The batch, the due letters, the queued re-mails and the batch's own notice / re-mail rows decide what is on screen and whether Approve is
  // allowed: if any read fails the page says so (with Retry) instead of "no batch this week" (which would offer Start over an approved batch and
  // hide its print pack) or a disabled Approve over an empty list.
  const failedPage = (e: unknown) => {
    console.error('[awol/batch] this week', { error: e })
    return (
      <div className={cn(WIDE_PAGE, 'py-6')}>
        <BatchHeading />
        <LoadFailedAlert what={"this week's batch"} />
      </div>
    )
  }

  let batch: Awaited<ReturnType<typeof getCurrentBatch>>
  try {
    batch = await getCurrentBatch(weekOf)
  } catch (e) {
    return failedPage(e)
  }

  // The past-batches rollup is its own panel: a failed read says so there and never shows "0% (0/0)". Past batches exclude the in-progress
  // current batch (already shown in BatchClient) so it isn't duplicated as row 1 of the strip.
  const pastStripPromise = loadPastBatchesStrip(sb, batch?.id ?? null).catch((e) => {
    console.error('[awol/batch] past batches', { error: e })
    return null
  })

  let dueItemsData: Awaited<ReturnType<typeof loadDueItems>>
  let noticeRows: any[]
  let riderRows: any[]
  let pendingRidersCount: number
  try {
    ;[dueItemsData, noticeRows, riderRows, pendingRidersCount] = await Promise.all([
      loadDueItems(weekOf),
      batch
        ? readRows(
            sb.from('awol_notices').select('id, sequence, pdf_path, address_snapshot, approved_at, date_sent, case_id, registry_receipt_no, awol_cases(employees(full_name, guard_code))')
              .eq('awol_batch_id', batch.id),
          )
        : Promise.resolve([]),
      batch
        ? readRows(
            sb.from('awol_notice_remails')
              .select('id, notice_id, pdf_path, registry_receipt_no, remailed_at, awol_notices(sequence, case_id, awol_cases(employees(full_name, guard_code)))')
              .eq('batch_id', batch.id),
          )
        : Promise.resolve([]),
      countQueuedRiders(sb),
    ])
  } catch (e) {
    return failedPage(e)
  }

  const due = computeWhoIsDue(dueItemsData, weekOf)
  // Advisory only (it never blocks Generate / Approve): a failed check keeps the page, with one warning naming it.
  let rbtdCheckFailed = false
  const rbtdMap = await getPendingRbtdsForGuards(sb, due.map((d) => d.employeeId)).catch((e) => {
    console.error('[awol/batch] back-to-duty check failed', { error: e })
    rbtdCheckFailed = true
    return new Map<string, { id: string; reviewStatus: string }>()
  })
  const pendingRbtds: Record<string, { id: string; reviewStatus: string }> = Object.fromEntries(rbtdMap)
  const generatedNotices = noticeRows.map((n: any) => ({
    noticeId: n.id,
    caseId: n.case_id ?? '',
    pdfPath: n.pdf_path ?? null,
    sequence: n.sequence,
    employeeName: n.awol_cases?.employees?.full_name ?? '',
    guardCode: n.awol_cases?.employees?.guard_code ?? '',
    detachmentName: '',
    addressSnapshot: n.address_snapshot ?? null,
    approvedAt: n.approved_at ?? null,
    dateSent: n.date_sent ?? null,
    registryReceiptNo: n.registry_receipt_no ?? null,
  }))

  // Riders (PR8 re-mail sidecar rows) attached to this batch — flattened to
  // plain data (no nested Supabase row objects) before crossing the
  // server→client boundary.
  const riders = (riderRows as any[]).map((r) => ({
    remailId: r.id as string,
    noticeId: (r.notice_id ?? '') as string,
    sequence: (r.awol_notices?.sequence ?? null) as number | null,
    caseId: (r.awol_notices?.case_id ?? '') as string,
    guardName: (r.awol_notices?.awol_cases?.employees?.full_name ?? '') as string,
    guardCode: (r.awol_notices?.awol_cases?.employees?.guard_code ?? '') as string,
    pdfPath: (r.pdf_path ?? null) as string | null,
    registryReceiptNo: (r.registry_receipt_no ?? null) as string | null,
    remailedAt: (r.remailed_at ?? null) as string | null,
  }))
  const pastStrip = await pastStripPromise

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <BatchHeading />
      {rbtdCheckFailed && (
        <div className="mb-4">
          <BatchWarningAlert>Couldn&apos;t check: back-to-duty requests. Those warnings may be missing.</BatchWarningAlert>
        </div>
      )}
      <BatchClient
        batchId={batch?.id ?? null}
        weekOf={batch?.week_of ?? weekOf}
        batchStatus={batch?.status ?? null}
        dueItems={due}
        generatedNotices={generatedNotices}
        postageCount={batch?.postage_count ?? 0}
        postageTotal={batch?.postage_total ?? 0}
        transmittalPath={batch?.transmittal_pdf_path ?? null}
        pendingRbtds={pendingRbtds}
        riders={riders}
        ridersDue={pendingRidersCount}
        canEdit={canEdit}
      />
      <div className="mt-6">
        {pastStrip ? (
          <PastBatchesStrip batches={pastStrip.pastBatches} overall={pastStrip.overall} />
        ) : (
          <BatchWarningAlert>Couldn&apos;t load past batches. The returned rate is not shown because it would be wrong.</BatchWarningAlert>
        )}
      </div>
    </div>
  )
}

/** Delivery-outcome rollup, per batch, for the last 8 non-cancelled batches —
 *  read-only, feeds the PastBatchesStrip below the current-batch card.
 *
 *  Counting: each batch counts its OWN mailings — original notices under their
 *  `awol_batch_id`, and each COMPLETED re-mail rider under its `batch_id`. A
 *  letter that was later re-mailed shows its LATEST known delivery outcome
 *  (notice-level `delivery_status`) in EVERY batch row it appears in — the
 *  original-batch notice row and the re-mail-batch rider row both read that
 *  same current status. This is an accepted trend-stat imprecision (spec §11,
 *  mirrored in the strip caption "latest known outcome"): the original batch
 *  still counts the letter (it isn't excluded), but with today's outcome
 *  rather than the outcome at the time that batch mailed. Net effect: the
 *  total across all batch rows equals the number of postage events.
 *
 *  `currentBatchId` (the in-progress batch already rendered above in
 *  BatchClient) is excluded so it isn't duplicated as row 1 of the strip; null
 *  in the no-batch-yet branch (nothing to exclude). Limit stays 8 AFTER
 *  exclusion. */
async function loadPastBatchesStrip(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  currentBatchId: string | null,
): Promise<{
  pastBatches: PastBatchRow[]
  overall: { mailed: number; returned: number; ratePct: number }
}> {
  let batchesQuery = sb
    .from('awol_batches')
    .select('id, week_of, status, postage_count')
    .neq('status', 'cancelled')
  if (currentBatchId) batchesQuery = batchesQuery.neq('id', currentBatchId)
  // Every read here throws on a failure: a missing outcome count would show as 0 delivered / 0 returned and "0% (0/0)", a confident wrong number.
  const pastBatches = await readRows(batchesQuery
    .order('week_of', { ascending: false })
    .limit(8))

  const batchIds = pastBatches.map((b: any) => b.id)
  const [outcomeNotices, outcomeRiders] = batchIds.length
    ? await Promise.all([
        readRows(sb.from('awol_notices').select('awol_batch_id, delivery_status').in('awol_batch_id', batchIds).not('approved_at', 'is', null)),
        readRows(sb.from('awol_notice_remails').select('batch_id, awol_notices(delivery_status)').in('batch_id', batchIds).not('remailed_at', 'is', null)),
      ])
    : [[], []]

  type Counts = { delivered: number; returned: number; awaiting: number }
  const byBatch = new Map<string, Counts>()
  for (const b of pastBatches) byBatch.set(b.id, { delivered: 0, returned: 0, awaiting: 0 })

  const bump = (batchId: string | null | undefined, status: string | null | undefined) => {
    if (!batchId) return
    const c = byBatch.get(batchId)
    if (!c) return
    if (status === 'delivered') c.delivered += 1
    else if (status === 'returned') c.returned += 1
    else if (status === 'mailed') c.awaiting += 1
  }

  for (const n of outcomeNotices as any[]) bump(n.awol_batch_id, n.delivery_status)
  // A rider's CURRENT outcome counts toward the batch it rode (batch_id on
  // the remail row), not the original notice's awol_batch_id.
  for (const r of outcomeRiders as any[]) bump(r.batch_id, r.awol_notices?.delivery_status)

  const rows: PastBatchRow[] = pastBatches.map((b: any) => {
    const c = byBatch.get(b.id) ?? { delivered: 0, returned: 0, awaiting: 0 }
    return {
      id: b.id as string,
      weekOf: b.week_of as string,
      status: b.status as string,
      postageCount: (b.postage_count ?? 0) as number,
      delivered: c.delivered,
      returned: c.returned,
      awaiting: c.awaiting,
    }
  })

  let mailed = 0
  let returned = 0
  for (const c of byBatch.values()) {
    mailed += c.delivered + c.returned + c.awaiting
    returned += c.returned
  }
  const ratePct = mailed ? Math.round((returned / mailed) * 100) : 0

  return { pastBatches: rows, overall: { mailed, returned, ratePct } }
}
