'use client'

// components/movements/MovementCardDetails.tsx
//
// Everything the trimmed phone card moved off its face (design §10.2), in one region the "Details ▾" button opens.
// Order: Detachment · Supervisor · Contact · Position · View full report / Print · Coverage · the rest (dates, status,
// who filed, flags, links, nudge note), then — only when a movement record exists — MovementDetailsBody (typed
// details, review, files). A row with no movement id (Out Guards status-only, New Guards with no report) never mounts
// the body: it fetches by id.
//
// Rendered conditionally by the card ({open && …}), never a CSS-hidden block.

import { useState } from 'react'
import Link from 'next/link'
import type { Row } from '@/app/dashboard/admin/deployment/guard-movement/GuardMovementSection'
import type { RbtdProof, RbtdProofFile } from '@/lib/movements/rbtd-proof'
import { PhoneNumber } from '@/components/PhoneNumber'
import { RolePill } from '@/components/movements/RolePill'
import SystemFiledBadge from '@/components/movements/SystemFiledBadge'
import DisciplineCasePill from '@/components/movements/DisciplineCasePill'
import MovementDetailsBody from '@/components/movements/MovementDetailsBody'
import CoverageCell from '@/app/dashboard/admin/deployment/guard-movement/CoverageCell'
import { fmtDateRangeParts, isPrintableRow, orderPrintLabel } from '@/lib/movements/format'
import { trainingWarningTooltip } from '@/lib/movements/training-warning'
import { statusPill } from '@/components/admin/queue-page/tokens'
import { REQUEST_TYPE_SHORT } from '@/app/dashboard/admin/deployment/guard-movement/tracker/bucket'
import { formatNoticeSequence } from '@/lib/awol/links'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { dateLines, hasNoRecord, wasLine, type CardTab } from '@/app/dashboard/admin/deployment/guard-movement/tracker/row-display'
import { cn } from '@/lib/utils'
import { supervisorNowAt } from '@/lib/movements/supervisor-site'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export type MovementCardDetailsProps = {
  row: Row
  /** 'queue' (#2609 PR 3b-2a): no Supervisor row, Coverage shown (queue rows carry relievers), Change Status shown. */
  tab: CardTab | 'queue'
  /** The region id the Details button controls. */
  id: string
  viewerIsAdmin: boolean
  guardProfileBase: string | null
  canEdit: boolean
  /** Whether the viewer may act on a Resignation the nightly run filed (canActOnAutoFiledResignation). Absent = no (fail closed): the menu then offers such a row nothing to change. */
  canActOnAutoFiledResignation?: boolean
  basePath: string
  /** The nudge note (Out Guards "Needs action"). */
  note?: React.ReactNode
  /** Records: status changes live in the Action menu only (§10.4). */
  hideChangeStatus?: boolean
  /** The card's `today` (PHT) for the day-count flags. */
  today?: string
}

const LINK = cn('inline-flex items-center text-blue-700 hover:underline', TAP_ALWAYS)

function Item({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-gray-500">{label}</dt>
      <dd className="min-w-0 text-gray-900">{children}</dd>
    </>
  )
}

/** One proof file: a 64 px thumbnail that opens it in a new tab; a non-image, or an image that fails to load (no access, gone, the
 *  signed link expired), is a plain "Open <label>" link instead. Mounted only while Details is open, so the images load on expand. */
function ProofFile({ file }: { file: RbtdProofFile }) {
  const [failed, setFailed] = useState(false)
  if (!file.image || failed) {
    return <a href={file.href} target="_blank" rel="noopener noreferrer" className={LINK}>Open {file.label}</a>
  }
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <a href={file.href} target="_blank" rel="noopener noreferrer" aria-label={`Open ${file.label}`} className={cn(TAP_ALWAYS, 'inline-flex items-center')}>
        {/* eslint-disable-next-line @next/next/no-img-element -- the attachment route 302s to a short-lived signed URL; next/image would proxy and cache it */}
        <img src={file.href} alt={file.label} width={64} height={64} loading="lazy" onError={() => setFailed(true)} className="h-16 w-16 rounded-md border object-cover" />
      </a>
      <span className="max-w-24 text-xs text-muted-foreground">{file.label}</span>
    </span>
  )
}

function ProofBlock({ proof }: { proof: RbtdProof }) {
  return (
    <div className="flex flex-col gap-1.5">
      {proof.count === null && <span>Couldn&apos;t count the proof files. Open the full report to check.</span>}
      {proof.count === 0 && <span>No proof files attached.</span>}
      {proof.files.length > 0 && (
        <span className="flex flex-wrap items-start gap-3">
          {proof.files.map((f) => <ProofFile key={f.href} file={f} />)}
        </span>
      )}
    </div>
  )
}

export default function MovementCardDetails({
  row, tab, id, viewerIsAdmin, guardProfileBase, canEdit, canActOnAutoFiledResignation, basePath, note, hideChangeStatus, today,
}: MovementCardDetailsProps) {
  const noRecord = hasNoRecord(row)
  const dl = today ? dateLines(row, today) : null
  const was = wasLine(row)
  const { dateRange, dayLabel } = fmtDateRangeParts(row.effective_date, row.expected_return)
  const sc = row.supervisor_contact
  const showStatus = !noRecord && tab === 'out-guards'
  const status = statusPill(row.review_status)

  return (
    <div
      role="region"
      id={id}
      aria-label={`Details for ${row.guard_name}`}
      // Card-scoped lift: PhoneNumber's copy button (32 px) and unsized number link, and the coverage help button
      // (16 px) are shared components; every nested target reaches 44 px from here, without editing them.
      className="space-y-3 text-sm [&_a]:inline-flex [&_a]:items-center [&_a]:min-h-11 [&_a]:min-w-11 [&_button]:min-h-11 [&_button]:min-w-11"
    >
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <Item label="Detachment">
          {row.detachment_id ? (
            viewerIsAdmin ? (
              <Link href={`/dashboard/admin/clients/detachments/${row.detachment_id}`} className={LINK}>{row.detachment_name ?? '—'}</Link>
            ) : (
              <span>{row.detachment_name ?? '—'}</span>
            )
          ) : (
            <span className="inline-flex flex-wrap items-center gap-x-2">
              <span>None assigned</span>
              {viewerIsAdmin && canEdit && row.guard_id && guardProfileBase && (
                <Link href={`${guardProfileBase}/${row.guard_id}`} className={LINK}>Assign post →</Link>
              )}
            </span>
          )}
          {row.pooledWith && (
            <span className="ml-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500">Pool · {row.pooledWith}</span>
          )}
        </Item>

        {tab === 'out-guards' && row.detachment_id && (
          <Item label="Supervisor">
            {sc ? (
              <span className="inline-flex flex-wrap items-center gap-x-2">
                <span>{sc.name}{sc.position && sc.position !== 'Detachment Commander' ? ` · ${sc.position}` : ''}</span>
                {sc.phoneUnavailable ? <span>Number unavailable</span> : <PhoneNumber value={sc.phone} />}
              </span>
            ) : row.supervisor_contact_unavailable ? 'Supervisor unavailable' : 'No supervisor assigned'}
            {supervisorNowAt(row) && <span className="ml-2 text-gray-500">now at {supervisorNowAt(row)}</span>}
          </Item>
        )}

        {row.guard_contact_number && (
          <Item label="Contact"><PhoneNumber value={row.guard_contact_number} /></Item>
        )}
        {row.guard_position && <Item label="Position">{row.guard_position}</Item>}

        {row.id && viewerIsAdmin && (
          <Item label="Report">
            <span className="inline-flex flex-wrap items-center gap-x-4">
              <Link href={`${basePath}/${row.id}`} className={LINK}>View full report</Link>
              {isPrintableRow(row) && (
                <Link href={`${basePath}/${row.id}/print`} target="_blank" rel="noopener noreferrer" className={LINK}>
                  {orderPrintLabel(row.movement_type)}
                </Link>
              )}
            </span>
          </Item>
        )}

        {(tab === 'out-guards' || tab === 'queue') && (
          <Item label="Coverage">
            <CoverageCell relievers={row.relievers} explainBlank hasDetachment={!!row.detachment_id} />
          </Item>
        )}

        {row.effective_date && (
          <Item label="Dates">{dateRange}{dayLabel ? ` (${dayLabel})` : ''}</Item>
        )}
        {showStatus && (
          <Item label="Status">
            <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${status.cls}`}>{status.label}</span>
          </Item>
        )}
        {!noRecord && (
          <Item label="Filed">
            <span className="inline-flex flex-wrap items-center gap-1.5">
              {row.submitted_by === SYSTEM_ACTOR_ID ? (
                <span>System</span>
              ) : (
                <>
                  <span>{row.supervisor_name}</span>
                  <RolePill name={row.supervisor_name} isAdmin={!!row.submitted_by_admin} large />
                </>
              )}
              <SystemFiledBadge row={row} large />
            </span>
          </Item>
        )}

        {tab === 'queue' && row.movement_type === 'request_back_to_duty' && row.rbtd_proof && (
          <Item label="Proof"><ProofBlock proof={row.rbtd_proof} /></Item>
        )}

        {(was || row.duplicate_of || row.training_warning || (row.movement_type === 'request_back_to_duty' && row.rbtd_is_discipline_case)
          || dl?.returns || dl?.dueBack || noRecord) && (
          <Item label="Flags">
            <span className="flex flex-col gap-0.5">
              {was && <span>{was}</span>}
              {row.duplicate_of && <span>Duplicate of another row (same guard, type, date, detachment)</span>}
              {row.training_warning && <span>Training gap: {trainingWarningTooltip(row.training_warning)}</span>}
              {row.movement_type === 'request_back_to_duty' && row.rbtd_is_discipline_case && (
                <DisciplineCasePill reason={`${row.rbtd_violation_count ?? 0} violation(s)`} />
              )}
              {dl?.returns && <span>{dl.returns}</span>}
              {dl?.dueBack && <span>{dl.dueBack}</span>}
              {noRecord && <span>{row.pending_report ? 'Report filed, not yet reviewed' : 'Nobody filed one'}</span>}
            </span>
          </Item>
        )}

        {viewerIsAdmin && (row.open_awol_case || row.origin_request) && (
          <Item label="Links">
            <span className="flex flex-col">
              {row.open_awol_case && (
                <a href={row.open_awol_case.href} className={LINK}>
                  AWOL case →{formatNoticeSequence(row.open_awol_case.sequence) ? ` ${formatNoticeSequence(row.open_awol_case.sequence)}` : ''}
                </a>
              )}
              {row.origin_request && (
                <a href={`/dashboard/admin/deployment/guard-request/${row.origin_request.id}`} className={LINK}>
                  ⤷ from {REQUEST_TYPE_SHORT[row.origin_request.type] ?? 'request'} request →
                </a>
              )}
            </span>
          </Item>
        )}

        {note && <Item label="Nudges">{note}</Item>}
      </dl>

      {row.id && (
        <div className="space-y-3 border-t border-gray-100 pt-2">
          <MovementDetailsBody
            row={row}
            showHeader={false}
            compact={false}
            showSubmitterReviewer
            identityInHead
            showAoControlNo
            largeText
            hideChangeStatus={hideChangeStatus}
            viewerIsAdmin={viewerIsAdmin}
            guardProfileBase={guardProfileBase}
            canEdit={canEdit}
            canActOnAutoFiledResignation={canActOnAutoFiledResignation}
          />
        </div>
      )}
    </div>
  )
}
