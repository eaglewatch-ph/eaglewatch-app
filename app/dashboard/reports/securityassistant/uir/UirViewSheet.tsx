'use client'

// Slide-out sheet that shows a read-only summary of a single UIR row
// straight from the queue. Edit still navigates to the full /uir/[id]
// page (which has the approval / revision / reject controls); the sheet
// is the "quick look" stop in between. Modeled after MovementViewSheet
// so the UIR queue and the GM dashboard share the same drawer affordance.

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import Image from 'next/image'
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetClose,
} from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import { createClient } from '@/lib/supabase/client'
import { RISK_CATEGORY_COLORS, type RiskCategory } from '@/types/reports'
import { UIR_DETAIL_SELECT, fetchFullUir, type UirNarrative } from '@/lib/uir/fetch-full-uir'
import PhotoLightbox from '@/components/PhotoLightbox'
import AiGrammarPanel from '@/components/reports/ai-grammar/AiGrammarPanel'
import { useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'
import { UIR_NARRATIVE_FIELDS, pickNarrativeValues, type NarrativeField } from '@/lib/reports/narrative-fields'
import { useUirCopy } from '@/lib/uir/use-uir-copy'
import { uirPdfHref } from '@/lib/uir/copy-uir'
import type { UirForCopy } from '@/lib/uir/format-uir-copy'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu'
import { UirShareLinkDialog } from './UirShareLinkDialog'
import { UirLiveLinkChip } from './UirLiveLinkChip'
import { useMcdoRow } from './McdoRowsContext'
import McdoSendPanel from '@/components/reports/McdoSendPanel'
import { TAP_MD, TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import FiledLateChip from '@/components/uir/FiledLateChip'

type TriggerRow = {
  id: string
  uir_ref: string | null
  guard_name: string | null
  detachment_name: string | null
  store_name: string | null
  review_status: string
  // Audit attribution carried straight from the queue row so the sheet can
  // render "Approved by X · MMM d, h:mm a" without a second fetch.
  reviewer_name: string | null
  reviewed_at: string | null
  approved_by_name: string | null
  approved_at: string | null
  rejected_by_name: string | null
  rejected_at: string | null
  rejection_reason: string | null
  reviewer_notes: string | null
  /** Readable only through a coverage window: no share link, no McDo resend. */
  view_only?: boolean
}


interface Props {
  row: TriggerRow
  /** Controlled open state. When provided, the row (caller) owns open/close;
   *  the built-in "View" SheetTrigger still toggles it via onOpenChange.
   *  Omit for the standalone self-managed behavior. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Render the built-in "View" trigger button (default). The row turns it off when its own link already reads "View" (a viewer
   *  without edit rights), so the cluster never shows two; the row click still opens the sheet through `open`. */
  showTrigger?: boolean
  /** When true, show the "Link live" chip in the drawer header. */
  linkLive?: boolean
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  /** The server-computed UIR review hint (reviewHint('uir_review')). The panel mounts only when true AND the row is pending AND canEdit. */
  aiReviewHint?: boolean
}

function RiskPill({ value }: { value: string | null }) {
  if (!value) {
    return (
      <span className="inline-flex items-center justify-center px-2 py-0.5 rounded-full border border-gray-200 text-[11px] text-gray-400">
        No risk code
      </span>
    )
  }
  const v = value as RiskCategory
  const color = RISK_CATEGORY_COLORS[v] ?? 'bg-gray-100 border-gray-300 text-gray-700'
  const label = value.charAt(0).toUpperCase() + value.slice(1)
  return (
    <span className={`inline-flex items-center justify-center px-2 py-0.5 rounded-full border text-[11px] font-semibold ${color}`}>
      Code {label}
    </span>
  )
}

function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[120px_1fr] gap-3 py-1.5 border-b border-gray-100 last:border-b-0">
      <p className="text-[11px] uppercase tracking-wide text-gray-500 font-medium">{label}</p>
      <div className="text-sm text-gray-800 break-words">{children}</div>
    </div>
  )
}

/** The narrative field keys the shared context owns — one module constant, not rebuilt per render. */
export const NARRATIVE: readonly string[] = UIR_NARRATIVE_FIELDS

export default function UirViewSheet({ row, open: controlledOpen, onOpenChange, showTrigger = true, linkLive, canEdit = false, aiReviewHint = false }: Props) {
  const [internalOpen, setInternalOpen] = useState(false)
  const isControlled = controlledOpen !== undefined
  const open = isControlled ? controlledOpen : internalOpen
  const setOpen = (v: boolean) => {
    if (!isControlled) setInternalOpen(v)
    onOpenChange?.(v)
  }
  const [data, setData] = useState<UirNarrative | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const text = useReportText()   // null when this row has no provider (hint off, or a test)
  const mcdo = useMcdoRow(row.id)   // chip is null for any row outside McDonald's approved list
  // Hand the loaded row's real narrative_rev to the shared context so the panel (and the fields below) key on it.
  useEffect(() => {
    if (data) text?.applyServerUpdate(pickNarrativeValues(data, UIR_NARRATIVE_FIELDS), Number(data.narrative_rev ?? 0))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- push once per loaded row; applyServerUpdate is stable
  }, [data])
  const textRef = useRef(text)
  textRef.current = text
  /** The narrative as the page now knows it: the shared context once it has adopted the loaded row, else the loaded row. */
  const narrativeText = (n: UirNarrative, key: string): string | null => {
    if (text && text.rev >= 0 && NARRATIVE.includes(key)) return text.values[key as NarrativeField] ?? null
    return (n as unknown as Record<string, string | null>)[key] ?? null
  }
  // Looked up once per render and used at both sites below.
  const actionsText = data ? narrativeText(data, 'actions_taken') : null

  // Lazy-load full UIR detail when the sheet first opens. Keeps the queue
  // page payload small (the queue itself only carries summary columns).
  useEffect(() => {
    if (!open || data) return
    let cancelled = false
    setLoading(true)
    setError(null)
    const supabase = createClient()
    ;(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: full, error: fetchErr } = await (supabase as any)
        .from('guard_uirs')
        .select(UIR_DETAIL_SELECT)
        .eq('id', row.id)
        .is('deleted_at', null)
        .maybeSingle()
      if (cancelled) return
      if (fetchErr) { setError(fetchErr.message); setLoading(false); return }
      if (!full) { setError('UIR not found (or you do not have access).'); setLoading(false); return }
      setData(full as UirNarrative)
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [open, row.id, data])

  // Resolve storage paths to public URLs — same shape as the [id] page.
  const photoUrls: string[] = (() => {
    if (!data?.photo_urls) return []
    const supabase = createClient()
    return data.photo_urls.map((p) =>
      p.startsWith('http')
        ? p
        : supabase.storage.from('photos').getPublicUrl(p).data.publicUrl,
    )
  })()

  // Attribution copy mirrors what ActionAttribution renders in the queue row.
  let attributionLabel = ''
  let attributionWho: string | null = null
  let attributionWhen: string | null = null
  if (row.review_status === 'for_revision') {
    attributionLabel = 'Sent for revision by'
    attributionWho = row.reviewer_name
    attributionWhen = row.reviewed_at
  } else if (row.review_status === 'approved') {
    attributionLabel = 'Approved by'
    attributionWho = row.approved_by_name ?? row.reviewer_name
    attributionWhen = row.approved_at ?? row.reviewed_at
  } else if (row.review_status === 'rejected') {
    attributionLabel = 'Rejected by'
    attributionWho = row.rejected_by_name
    attributionWhen = row.rejected_at
  }

  const getUir = async (): Promise<UirForCopy> => {
    const n = data ?? (await fetchFullUir(row.id))
    if (!n) throw new Error('UIR not found')
    const live = textRef.current
    const nt = (k: NarrativeField, fallback: string | null) => (live && live.rev >= 0 ? live.values[k] ?? null : fallback)
    return {
      id: row.id,
      uir_ref: row.uir_ref,
      guard_name: row.guard_name,
      location_name: row.detachment_name ?? row.store_name,
      review_status: row.review_status,
      risk_category: n.risk_category,
      incident_type: n.incident_type,
      incident_date: n.incident_date,
      created_at: n.created_at,
      who_text: nt('who_text', n.who_text),
      what_text: nt('what_text', n.what_text),
      when_text: n.when_text,
      where_text: nt('where_text', n.where_text),
      why_text: nt('why_text', n.why_text),
      how_text: nt('how_text', n.how_text),
      actions_taken: nt('actions_taken', n.actions_taken),
      agency_notified: n.agency_notified,
      guard_controllable: n.guard_controllable,
      latitude: n.latitude,
      longitude: n.longitude,
      email_recipients: n.email_recipients,
    }
  }
  const { copyText, copyEmail, copyLink, busy: copyBusy } = useUirCopy({ id: row.id, getUir })
  const [shareOpen, setShareOpen] = useState(false)

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      {showTrigger && (
        <SheetTrigger asChild>
          {/* TAP_MD (not this file's own TAP_ALWAYS) — this trigger's only render
              site is UirApprovalClient's actions cluster (Edit/View Link + Action ▾),
              which switches at md; growing it alone in that flex-wrap row would look
              broken next to its siblings. */}
          <button
            type="button"
            className={`inline-flex items-center text-xs text-gray-600 hover:text-gray-900 font-medium ${TAP_MD}`}
          >
            View
          </button>
        </SheetTrigger>
      )}

      <SheetContent
        side="right"
        className="sm:max-w-md w-full overflow-y-auto"
      >
        <SheetHeader>
          <div className="flex items-center gap-2 flex-wrap">
            <ReportStatusBadge value={row.review_status} />
            <RiskPill value={data?.risk_category ?? null} />
          </div>
          <SheetTitle className="text-base mt-1">
            {row.guard_name ?? 'Unknown guard'}
          </SheetTitle>
          <SheetDescription>
            {row.uir_ref && <span className="font-mono">{row.uir_ref} · </span>}
            {row.detachment_name ?? row.store_name ?? '—'}
            {linkLive && <UirLiveLinkChip className="ml-2 align-middle" />}
          </SheetDescription>
        </SheetHeader>

        <div className="px-4 pb-4 space-y-4">
          {loading && <p className="text-sm text-gray-500 py-6">Loading…</p>}
          {error && (
            <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">
              {error}
            </p>
          )}
          {data && (
            <>
              {/* Rejection reason gets top billing when the UIR was rejected.
                  Historically this was the #1 missing piece for guards trying
                  to understand why an SA bounced their report. */}
              {row.review_status === 'rejected' && (
                <div className="bg-red-50 border border-red-200 rounded-md p-3">
                  <p className="text-[11px] uppercase tracking-wide text-red-700 font-semibold mb-1">
                    Rejection reason
                  </p>
                  {row.rejection_reason ? (
                    <p className="text-sm text-red-900 whitespace-pre-wrap">{row.rejection_reason}</p>
                  ) : (
                    <p className="text-sm italic text-red-700">No reason recorded (rejected before the field was required).</p>
                  )}
                </div>
              )}

              <section>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">
                  Incident
                </h3>
                <FieldRow label="Type">
                  {data.incident_type ?? <span className="text-gray-400">—</span>}
                </FieldRow>
                <FieldRow label="Date / Time"><PhtDateTime value={data.incident_date} preset="medium" /></FieldRow>
                <FieldRow label="Submitted">
                  <PhtDateTime value={data.created_at} preset="medium" />
                  <FiledLateChip incidentAt={data.incident_date} filedAt={data.filed_at} createdAt={data.created_at} className="ml-2" />
                </FieldRow>
              </section>

              {aiReviewHint && canEdit && row.review_status === 'pending' && (
                <UirSheetAiPanel id={row.id} status={row.review_status} />
              )}

              <section>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">
                  5W + H
                </h3>
                {(['who','what','when','where','why','how'] as const).map((w) => {
                  const v = narrativeText(data, `${w}_text`)
                  return (
                    <FieldRow key={w} label={w.toUpperCase()}>
                      {v
                        ? <span className="whitespace-pre-wrap">{v}</span>
                        : <span className="text-gray-400">—</span>}
                    </FieldRow>
                  )
                })}
              </section>

              <section>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">
                  Response
                </h3>
                <FieldRow label="Actions">
                  {actionsText
                    ? <span className="whitespace-pre-wrap">{actionsText}</span>
                    : <span className="text-gray-400">—</span>}
                </FieldRow>
                <FieldRow label="Agency notified">
                  {data.agency_notified ? 'Yes' : 'No'}
                </FieldRow>
                <FieldRow label="Guard-controllable">
                  {data.guard_controllable === null ? '—' : data.guard_controllable ? 'Yes' : 'No'}
                </FieldRow>
                {data.email_recipients && (
                  <FieldRow label="Email cc">{data.email_recipients}</FieldRow>
                )}
                {data.latitude != null && data.longitude != null && (
                  <FieldRow label="GPS">
                    {Number(data.latitude).toFixed(5)}, {Number(data.longitude).toFixed(5)}
                  </FieldRow>
                )}
              </section>

              {photoUrls.length > 0 && (
                <section>
                  <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
                    Photos
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {photoUrls.map((url, i) => (
                      <PhotoLightbox key={i} src={url} alt={`Photo ${i + 1}`} className="w-22">
                        <Image
                          src={url}
                          alt={`Photo ${i + 1}`}
                          width={88}
                          height={88}
                          className="w-22 h-22 object-cover rounded-md border border-gray-200"
                          loading="lazy"
                          unoptimized
                        />
                      </PhotoLightbox>
                    ))}
                  </div>
                </section>
              )}

              {mcdo.chip && (
                <section>
                  <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">
                    McDo form
                  </h3>
                  <McdoSendPanel uirId={row.id} isAdmin={mcdo.isAdmin} canEdit={mcdo.canEdit && canEdit} />
                </section>
              )}

              {(row.reviewer_notes || attributionLabel) && (
                <section>
                  <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">
                    Review
                  </h3>
                  {attributionLabel && (
                    <FieldRow label={attributionLabel}>
                      <span className="text-gray-800">{attributionWho ?? '—'}</span>
                      {attributionWhen && (
                        <span className="block text-[11px] text-gray-500"><PhtDateTime value={attributionWhen} preset="medium" /></span>
                      )}
                    </FieldRow>
                  )}
                  {row.reviewer_notes && (
                    <FieldRow label="Notes">
                      <span className="whitespace-pre-wrap">{row.reviewer_notes}</span>
                    </FieldRow>
                  )}
                </section>
              )}
            </>
          )}
        </div>

        <div className="mt-auto border-t border-gray-200 p-4 flex gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" disabled={copyBusy} className={TAP_ALWAYS}>
                Copy ▾
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onClick={copyText} disabled={copyBusy}>📋 Copy</DropdownMenuItem>
              <DropdownMenuItem onClick={copyEmail} disabled={copyBusy}>✉️ Copy for email</DropdownMenuItem>
              <DropdownMenuItem onClick={copyLink}>🔗 Copy link</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => window.open(uirPdfHref(row.id), '_blank', 'noopener')}>
                📄 Download PDF
              </DropdownMenuItem>
              {!row.view_only && (
                <DropdownMenuItem onSelect={(e) => { e.preventDefault(); setShareOpen(true) }}>
                  🌐 Share with client…
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          <UirShareLinkDialog uirId={row.id} open={shareOpen} onOpenChange={setShareOpen} canEdit={canEdit} aiReviewHint={aiReviewHint} reviewStatus={row.review_status} />
          <SheetClose asChild>
            <Button variant="outline" className={`flex-1 ${TAP_ALWAYS}`}>
              Close
            </Button>
          </SheetClose>
          <Button asChild className={`flex-1 ${TAP_ALWAYS}`}>
            {/* Button's asChild merges its className onto this Link at render (Radix
                Slot), but the guard reads source text — repeat the marker so it's
                greppable directly on the tag that ends up in the DOM. */}
            <Link href={`/dashboard/reports/securityassistant/uir/${row.id}`} className={TAP_ALWAYS}>
              Open Full Editor
            </Link>
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  )
}

/** Mounts the reviewer panel only once the row's provider has adopted the loaded narrative_rev
 *  (rev −1 is the placeholder): a panel keyed to the placeholder would ask the server, then ask again
 *  at the real rev. No provider ⇒ nothing (the sheet is then a plain read-only summary). */
function UirSheetAiPanel({ id, status }: { id: string; status: string }) {
  const text = useReportText()
  if (!text || text.rev < 0) return null
  return <AiGrammarPanel kind="uir" reportId={id} eligibilityKey={status} compact />
}
