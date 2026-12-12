'use client'

import { useState } from 'react'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import { deriveCaseStatus, formatCaseDate } from './lib/case-status'
import { StatusPill } from './CaseBadges'
import { FilterLink, AttachmentLink } from './CaseLinks'
import { deviationExplanationHref, rbtdExplanationHref } from './lib/explanation-href'
import { GuardExplanationUpload } from './GuardExplanationUpload'
import { caseIdOf } from './lib/seed-case'
import type { DeviationCaseRow, RbtdCaseRow } from './lib/types'
import { PhoneNumber } from '@/components/PhoneNumber'
import { Phone } from 'lucide-react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'

/** Tap-to-call line for a guard's contact number, shown under the drawer header. */
function GuardContactLine({ value }: { value: string | null }) {
  if (!value) return null
  return (
    <div className="flex items-center gap-1.5 text-sm text-gray-600 mt-1">
      <Phone className="h-3.5 w-3.5 flex-shrink-0 text-gray-400" />
      <PhoneNumber value={value} compact />
    </div>
  )
}

export type DrawerCase =
  | { tab: 'deviation'; row: DeviationCaseRow }
  | { tab: 'rbtd'; row: RbtdCaseRow }

/** "Copy link to this case" — writes ?case=<id> into the address bar (preserving the
 *  current filters + window) and the clipboard, so the recipient lands on this exact
 *  record. Mirrors the Showcase ShareControls copy pattern. Positioned to the left of
 *  the Sheet's built-in close (✕) button. */
function DrawerCopyLink({ caseId }: { caseId: string }) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  function copy() {
    const params = new URLSearchParams(window.location.search)
    params.set('case', caseId)
    const url = `${window.location.origin}${window.location.pathname}?${params.toString()}`
    window.history.replaceState(null, '', url)
    void navigator.clipboard?.writeText(url).then(() => {
      setCopied(true)
      flashTimer.after(() => setCopied(false), 1_800)
    })
  }
  return (
    <button
      type="button"
      onClick={copy}
      title="Copy a link to this case"
      className={cn(TAP_MD, 'absolute right-12 top-3.5 z-10 inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-xs font-medium text-gray-600 shadow-sm transition-colors hover:bg-gray-50 hover:text-gray-900')}
    >
      {copied ? (
        <>
          <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
          Copied
        </>
      ) : (
        <>
          <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" x2="12" y1="2" y2="15"/></svg>
          Copy link
        </>
      )}
    </button>
  )
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  if (value == null || value === '') return null
  return (
    <div className="flex flex-col">
      <dt className="text-[11px] uppercase tracking-wide text-gray-400">{label}</dt>
      <dd className="text-sm text-gray-800">{value}</dd>
    </div>
  )
}

function LinkBtn({ href, children }: { href: string; children: React.ReactNode }) {
  return <a href={href} className={cn(TAP_MD, 'inline-flex items-center text-sm text-indigo-600 hover:underline')}>{children}</a>
}

/** Header line of "click to filter the caseload" shortcuts (filer + detachment).
 *  Applying a filter closes the drawer so the filtered list is visible. */
function HeaderFilterShortcuts({ filerId, filerName, detachmentId, detachmentName, onPickFiler, onPickDetachment, onClose }: {
  filerId: string | null
  filerName: string | null
  detachmentId: string | null
  detachmentName: string | null
  onPickFiler: (id: string) => void
  onPickDetachment: (id: string) => void
  onClose: () => void
}) {
  if (!filerId && !detachmentId) return null
  return (
    <div className="text-xs text-gray-500">
      {filerId && (
        <>Filed by <FilterLink onPick={() => { onPickFiler(filerId); onClose() }} title="Filter caseload by this filer">{filerName ?? '—'}</FilterLink></>
      )}
      {filerId && detachmentId && ' · '}
      {detachmentId && (
        <>{filerId ? 'in ' : 'In '}<FilterLink onPick={() => { onPickDetachment(detachmentId); onClose() }} title="Filter caseload by this detachment">{detachmentName ?? '—'}</FilterLink></>
      )}
    </div>
  )
}

export function CaseDrawer({ active, today, onClose, onPickFiler, onPickDetachment, userId, canEdit, actionSlot }: {
  active: DrawerCase | null
  today: string
  onClose: () => void
  /** Click a filer / detachment name in the header to filter the caseload (?sup= / ?det=). */
  onPickFiler: (id: string) => void
  onPickDetachment: (id: string) => void
  /** Current user id (storage path for the guard-explanation uploader). */
  userId: string
  /** Whether the viewer can edit discipline records (gates the explanation uploader). */
  canEdit: boolean
  /** PR2 injects the action box here; PR1 passes nothing. `today` (PHT) lets the
   *  slot gate stalled-only affordances (the Nudge button). */
  actionSlot?: (active: DrawerCase, today: string) => React.ReactNode
}) {
  const open = active !== null
  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <SheetContent side="right" className="w-full sm:max-w-lg overflow-y-auto">
        {active && <DrawerCopyLink caseId={caseIdOf(active)} />}
        {active?.tab === 'deviation' && <DeviationBody row={active.row} today={today} onClose={onClose} onPickFiler={onPickFiler} onPickDetachment={onPickDetachment} userId={userId} canEdit={canEdit} />}
        {active?.tab === 'rbtd' && <RbtdBody row={active.row} today={today} onClose={onClose} onPickFiler={onPickFiler} onPickDetachment={onPickDetachment} />}
        {active && actionSlot?.(active, today)}
      </SheetContent>
    </Sheet>
  )
}

function DeviationBody({ row, today, onClose, onPickFiler, onPickDetachment, userId, canEdit }: {
  row: DeviationCaseRow
  today: string
  onClose: () => void
  onPickFiler: (id: string) => void
  onPickDetachment: (id: string) => void
  userId: string
  canEdit: boolean
}) {
  const status = deriveCaseStatus({
    hasIas: row.kind === 'ias', voidedAt: row.voidedAt, actionTaken: row.actionTaken, filedAt: row.filedAt, today,
  })
  return (
    <>
      <SheetHeader>
        <SheetTitle className="flex items-center gap-2">
          {row.guardName} <StatusPill status={status} />
        </SheetTitle>
        <SheetDescription>
          Manpower Deviation · {row.deviation} · {row.detachmentName}
          {row.blotterCaseNo ? ` · ${row.blotterCaseNo}` : ''}
          {row.filedAt ? ` · filed ${formatCaseDate(row.filedAt)}` : ''}
        </SheetDescription>
        <HeaderFilterShortcuts
          filerId={row.filedById} filerName={row.filedByName}
          detachmentId={row.detachmentId} detachmentName={row.detachmentName}
          onPickFiler={onPickFiler} onPickDetachment={onPickDetachment} onClose={onClose}
        />
        <GuardContactLine value={row.guardContactNumber} />
      </SheetHeader>

      <div className="px-4 pb-6 space-y-5">
        {row.kind === 'ias' ? (
          <>
            <section>
              <h4 className="text-xs font-semibold text-gray-500 mb-2">Incident</h4>
              <dl className="grid grid-cols-2 gap-3">
                <Row label="When" value={row.incidentWhen ? formatCaseDate(row.incidentWhen) : null} />
                <Row label="Time observed" value={row.timeObserved ? formatCaseDate(row.timeObserved) : null} />
                <Row label="Where" value={row.incidentWhere} />
                <Row label="Who" value={row.incidentWho} />
                <Row label="What" value={row.incidentWhat} />
                <Row label="Why" value={row.incidentWhy} />
              </dl>
            </section>
            <section>
              <h4 className="text-xs font-semibold text-gray-500 mb-2">Demerits & sign-off</h4>
              <dl className="grid grid-cols-2 gap-3">
                <Row label="Offense" value={row.offense} />
                <Row label="Demerits (offense)" value={row.demeritsOffense} />
                <Row label="Demerits (6-mo total)" value={row.demeritsTotal6mo} />
                <Row label="Commander signed" value={row.commanderSignedAt ? formatCaseDate(row.commanderSignedAt) : '— pending'} />
                <Row label="Discipline signed" value={row.disciplineOfficerSignedAt ? formatCaseDate(row.disciplineOfficerSignedAt) : '— pending'} />
                <Row label="Guard acknowledged" value={row.guardSignedAt ? formatCaseDate(row.guardSignedAt) : '— pending'} />
              </dl>
            </section>
          </>
        ) : (
          <section>
            <h4 className="text-xs font-semibold text-gray-500 mb-2">Flagged deviation</h4>
            <dl className="grid grid-cols-2 gap-3">
              <Row label="Category" value={row.deviationCategory} />
              <Row label="Reason" value={row.deviationReason} />
              <Row label="Flagged by" value={row.flaggedByName} />
              <Row label="Flagged on" value={row.filedAt ? formatCaseDate(row.filedAt) : null} />
            </dl>
            <p className="mt-3 text-xs text-gray-500">This deviation is awaiting an IAS form.</p>
          </section>
        )}

        {row.kind === 'ias' && row.iasId && (
          canEdit ? (
            <GuardExplanationUpload key={row.iasId} iasId={row.iasId} existingUrl={row.guardExplanationUrl} userId={userId} />
          ) : (
            <section className="pt-2 border-t">
              <h4 className="text-xs font-semibold text-gray-500 mb-2">Guard&apos;s explanation (hard copy)</h4>
              {deviationExplanationHref(row)
                ? <p className="text-sm"><AttachmentLink url={deviationExplanationHref(row) as string} /></p>
                : <p className="text-xs text-gray-400">No explanation uploaded yet.</p>}
            </section>
          )
        )}

        <section className="flex flex-col gap-1.5 pt-2 border-t">
          {row.guardId && <LinkBtn href={`/dashboard/admin/human-resources/employees/${row.guardId}?tab=discipline-information`}>Guard discipline tab →</LinkBtn>}
          {row.detachmentId && <LinkBtn href={`/dashboard/admin/master-lists/stores/${row.detachmentId}`}>Detachment profile →</LinkBtn>}
          {row.kind === 'flagged' && <LinkBtn href="/dashboard/admin/manhour/manpower-deviation">Open Manpower Deviation →</LinkBtn>}
          {row.kind === 'ias' && row.sourceType === 'biometric_violation' && <LinkBtn href="/dashboard/admin/manhour/biometrics">Source: Biometrics Audit →</LinkBtn>}
          {row.kind === 'ias' && row.sourceType === 'awol_case' && row.sourceId && <LinkBtn href={`/dashboard/admin/deployment/awol-notices/case/${row.sourceId}`}>Source: AWOL case →</LinkBtn>}
        </section>
      </div>
    </>
  )
}

function RbtdBody({ row, today, onClose, onPickFiler, onPickDetachment }: {
  row: RbtdCaseRow
  today: string
  onClose: () => void
  onPickFiler: (id: string) => void
  onPickDetachment: (id: string) => void
}) {
  const status = deriveCaseStatus({
    hasIas: !!row.iasRecordId, voidedAt: row.iasVoidedAt, actionTaken: row.iasActionTaken,
    filedAt: row.effectiveDate, today,
  })
  return (
    <>
      <SheetHeader>
        <SheetTitle className="flex items-center gap-2">
          {row.guardName} {row.iasRecordId
            ? <StatusPill status={status} />
            : <span className="inline-flex rounded-full bg-gray-100 text-gray-600 px-2 py-0.5 text-xs font-medium">{row.reviewStatus}</span>}
        </SheetTitle>
        <SheetDescription>
          RBTD · {row.detachmentName} · {formatCaseDate(row.effectiveDate)}
        </SheetDescription>
        <HeaderFilterShortcuts
          filerId={row.submittedById} filerName={row.submittedByName}
          detachmentId={row.detachmentId} detachmentName={row.detachmentName}
          onPickFiler={onPickFiler} onPickDetachment={onPickDetachment} onClose={onClose}
        />
        <GuardContactLine value={row.guardContactNumber} />
      </SheetHeader>
      <div className="px-4 pb-6 space-y-5">
        <section>
          <dl className="grid grid-cols-2 gap-3">
            <Row label="Violations" value={`${row.violationCount ?? 0}/4`} />
            <Row label="Review status" value={row.reviewStatus} />
            <Row label="IAS form" value={row.iasBlotter ?? '— not filed'} />
            <Row label="Guard's explanation" value={rbtdExplanationHref(row) ? <AttachmentLink url={rbtdExplanationHref(row) as string} /> : null} />
          </dl>
          <p className="mt-3 text-xs text-gray-500">RBTD review-state changes — and the guard&apos;s explanation upload — are made in the Guard Movements queue.</p>
        </section>
        <section className="flex flex-col gap-1.5 pt-2 border-t">
          <LinkBtn href={`/dashboard/admin/deployment/guard-movement/${row.id}`}>Open movement detail →</LinkBtn>
          {row.guardId && <LinkBtn href={`/dashboard/admin/human-resources/employees/${row.guardId}?tab=discipline-information`}>Guard discipline tab →</LinkBtn>}
          {row.detachmentId && <LinkBtn href={`/dashboard/admin/master-lists/stores/${row.detachmentId}`}>Detachment profile →</LinkBtn>}
        </section>
      </div>
    </>
  )
}
