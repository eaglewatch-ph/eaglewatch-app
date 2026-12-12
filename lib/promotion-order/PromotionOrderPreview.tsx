'use client'

import Image from 'next/image'
import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState, useTransition } from 'react'
import { Layers, Printer } from 'lucide-react'
import { ModKey } from '@/components/shortcuts/ModKey'
import AppWindowPrintTip from '@/components/print/AppWindowPrintTip'
import { useAutoPrint } from '@/lib/print/useAutoPrint'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import {
  LOAD_FAILED_TEXT,
  PROMOTION_ORDER_MAX_YEAR,
  PROMOTION_ORDER_MIN_YEAR,
  formatAllowance,
  emptyOrderReason,
  formatShortDate,
  isValidPromotionOrderDate,
  type PromotionOrderData,
  type PromotionOrderSignatory,
} from '@/lib/promotion-order/format-pure'

function stripPrintParam() {
  const url = new URL(window.location.href)
  url.searchParams.delete('print')
  window.history.replaceState(null, '', url.pathname + url.search + url.hash)
}

/** How long the picker waits after the last keystroke before saving a complete, valid date. */
export const DATE_COMMIT_DEBOUNCE_MS = 600
/** Shown when the date save rejects or throws (never the exception text). */
export const DATE_SAVE_FAILED_TEXT = "Couldn't save the date — try again."

interface DateControl {
  /** Current effective date shown in the picker (YYYY-MM-DD). */
  value: string
  /** Single-detachment: persist the picked date as the detachment's stored
   *  default (auto-save). A bound server action — safe to pass across the RSC
   *  boundary. Mutually exclusive with `navBaseHref`. */
  persist?: (date: string) => Promise<{ ok: true } | { error: string }>
  /** Cluster / ephemeral: base href (plain string, e.g. `…?dets=a,b`) that the
   *  picker appends the chosen date to and navigates. Used instead of `persist`
   *  when the date is not saved (a cluster has no single detachment to save to). */
  navBaseHref?: string
  /** View-only admin: the date is shown but cannot be changed (the save action
   *  needs Clients edit). Only meaningful for a single detachment. */
  readOnly?: boolean
}

interface ClusterControl {
  /** Name of the shared Detachment Commander (for the picker label). */
  dcName: string
  /** This detachment's id (always included on the sheet). */
  selfId: string
  /** Other active sites sharing that DC — individually pickable. */
  siblings: { id: string; name: string }[]
  /** Sibling ids currently included on the sheet (subset of `siblings`). */
  selectedIds: string[]
  /** Preview route base path, e.g. `/…/promotion-order`. */
  basePath: string
  /** Order-date param to preserve across a selection change, if any. */
  dateParam: string | null
}

interface Props {
  data: PromotionOrderData
  /** Href of the PDF download route (query params already applied). */
  downloadHref: string
  /** Optional signatory-editor link (defaults to the settings page). */
  editSignatoriesHref?: string
  /** When present, renders an order-date picker in the toolbar. Omitted on
   *  entry points whose date is fixed by the source record (e.g. the
   *  per-employee promotion order). */
  dateControl?: DateControl
  /** When present, renders a "include sibling sites under this DC" toggle. */
  clusterControl?: ClusterControl
  /** Entry points without a picker (the per-employee order): where the order date is edited. Shown, with the
   *  "using today's date" hint, when the order is undated. */
  dateSourceHref?: string
}

/** Shown instead of the sheet when the order's data could not be loaded: no sheet, no Print / Download, nothing to auto-print. */
export function PromotionOrderLoadFailed() {
  const safeRefresh = useSafeRefresh()
  return (
    <div className="min-h-dvh bg-gray-100 flex items-center justify-center p-6">
      <div role="alert" className="max-w-md rounded-md border border-red-200 bg-white p-6 text-center shadow-sm">
        <p className="text-sm text-slate-800">{LOAD_FAILED_TEXT}</p>
        <button
          type="button"
          onClick={() => { void safeRefresh() }}
          className="mt-3 px-3 py-1.5 bg-blue-600 text-white text-xs font-semibold rounded hover:bg-blue-700"
        >
          Refresh
        </button>
      </div>
    </div>
  )
}

/**
 * Shared on-screen Promotion Order sheet — the print-ready
 * "PROMOTION / REITERATION OF POSITION-RANK" document. Rendered identically
 * from the per-employee entry point and the per-detachment entry point so the
 * two never drift. The PDF download route renders the same data through
 * `PromotionOrderPdf`.
 */
export default function PromotionOrderPreview({
  data,
  downloadHref,
  editSignatoriesHref = '/dashboard/admin/settings/promotion-order',
  dateControl,
  clusterControl,
  dateSourceHref,
}: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [savedHint, setSavedHint] = useState<string | null>(null)
  const sheetRef = useRef<HTMLElement>(null)
  // A complete date has been typed and its debounced commit is scheduled but has not started yet.
  const [commitPending, setCommitPending] = useState(false)

  // An order with nobody on it is not printable: say why instead of offering a blank sheet.
  const isEmpty = data.rows.length === 0
  const emptyReason = emptyOrderReason(data)
  // From the moment a new date is typed until its save / navigation lands, the sheet still shows the OLD date: never
  // print or download it (this includes the debounce window, before any transition has started).
  const actionsDisabled = pending || commitPending || isEmpty

  // A "Print …" entry point links here with `?print=1`: open the print dialog once the letterhead has loaded, then drop
  // the param (shallow, so no server refetch) so a reload, Back or a date change does not reopen it. The strip runs only
  // after the print fires; it flips `wantsPrint` off, which just re-runs the hook's already-finished effect.
  const wantsPrint = useSearchParams().get('print') === '1'
  const printNow = useAutoPrint(sheetRef, wantsPrint && !actionsDisabled, stripPrintParam)
  // An empty order never auto-prints; drop the param too so it cannot fire later if the order fills in on a refresh.
  useEffect(() => {
    if (wantsPrint && isEmpty) stripPrintParam()
  }, [wantsPrint, isEmpty])

  // ── Order-date picker ──────────────────────────────────────────────────────────────────────────────────────────
  // The input keeps a local draft: typing a year emits 0002-…, 0020-…, 0202-… on the way to 2026, and none of those may
  // be saved or navigated to. Only a complete date with a year in 2000–2100 commits, after a short debounce, or at once
  // on blur / Enter. `committedRef` is the last value committed (or loaded), so a value never commits twice.
  const serverDate = dateControl?.value ?? ''
  // The date that is actually saved / in the URL ('' = undated, so the picker's "today" can still be picked to pin it).
  const savedDate = data.dateRaw ?? ''
  const [draft, setDraft] = useState(serverDate)
  const draftRef = useRef(serverDate)
  const lastServerRef = useRef(serverDate)
  const committedRef = useRef(savedDate)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // True once the user has changed the value; blur / Enter only commit a value the user actually changed, so focusing
  // and leaving an undated site's picker never pins the displayed "today" as its default.
  const dirtyRef = useRef(false)
  useEffect(() => {
    // The server's data changed (after a save / refresh). Adopt its date unless the user is mid-edit on another value.
    committedRef.current = savedDate
    if (lastServerRef.current === serverDate) return
    if (draftRef.current === lastServerRef.current || draftRef.current === '') {
      draftRef.current = serverDate
      dirtyRef.current = false
      setDraft(serverDate)
    }
    lastServerRef.current = serverDate
  }, [serverDate, savedDate])
  useEffect(() => () => { if (debounceRef.current) clearTimeout(debounceRef.current) }, [])

  function commitDate(v: string) {
    if (!dateControl) return
    if (v === committedRef.current) return
    const previous = committedRef.current
    committedRef.current = v
    if (dateControl.persist) {
      const persist = dateControl.persist
      setSavedHint('Saving…')
      startTransition(async () => {
        let rejected = false
        let signedOut = false
        let refreshOwed = false
        try {
          const res = await persist(v)
          // The server answered. An ok save revalidated the page (the action response carries the fresh sheet), so it adds no refresh of its own;
          // a returned error revalidated nothing, so it refreshes only when an earlier rejected save left the recovery refresh owed.
          refreshOwed = noteServerReached()
          if ('error' in res) {
            committedRef.current = previous
            setSavedHint(res.error)
          } else {
            refreshOwed = false
            dirtyRef.current = false
            setSavedHint('Saved as default ✓')
          }
        } catch (e) {
          // A rejecting server action (a deploy invalidated this tab's action ids, a dropped connection): fixed text only.
          committedRef.current = previous
          setSavedHint(actionFailureText(e, DATE_SAVE_FAILED_TEXT))
          signedOut = isSignedOutRejection(e)
          addBreadcrumbLazy('action.rejected', 'promotion-order:save-date')
          rejected = true
        }
        // A REJECTION (the save may have landed with only the reply lost) and an owed refresh probe first, awaited inside the transition so the
        // date input stays disabled until the probe is decided.
        // Signed out: a re-read is a session-less GET the middleware sends to /login (#2066), so skip it.
        if (signedOut) return
        if (rejected || refreshOwed) await safeRefresh()
      })
    } else if (dateControl.navBaseHref) {
      const base = dateControl.navBaseHref
      const sep = base.includes('?') ? '&' : '?'
      dirtyRef.current = false
      // No "Updating…" hint here: nothing would clear it once the navigation lands; the disabled input shows the wait.
      startTransition(() => {
        router.push(v ? `${base}${sep}date=${v}` : base)
      })
    }
  }

  function clearDebounce() {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = null
    setCommitPending(false)
  }

  function onDateInput(v: string) {
    draftRef.current = v
    dirtyRef.current = true
    setDraft(v)
    clearDebounce()
    if (isValidPromotionOrderDate(v)) {
      setCommitPending(true)
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null
        setCommitPending(false)
        commitDate(v)
      }, DATE_COMMIT_DEBOUNCE_MS)
    }
  }

  /** Blur / Enter: commit now. A complete valid date commits; an emptied input (not a half-typed one) clears the saved date. */
  function flushDate(input: HTMLInputElement) {
    clearDebounce()
    if (!dirtyRef.current) return
    const v = input.value
    if (isValidPromotionOrderDate(v)) commitDate(v)
    else if (v === '' && !input.validity.badInput) commitDate('')
  }

  // "Edit signatories" opens the settings page in another tab. Refresh the sheet the next time this window is back in
  // front (once per click), so it does not keep printing the old signatories.
  // Each click bumps `awaitingReturn`; the effect arms one pair of listeners per bump and disarms them when they fire.
  const [awaitingReturn, setAwaitingReturn] = useState(0)
  useEffect(() => {
    if (awaitingReturn === 0) return
    const disarm = () => {
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
    }
    // Silent probe-then-refresh; the listeners are disarmed only once the refresh actually ran, so an unreachable server
    // leaves the next focus to try again (the sheet would otherwise keep printing the old signatories).
    function onReturn() {
      if (document.visibilityState === 'hidden') return
      void safeRefresh({ silent: true }).then((r) => { if (r === 'refreshed') disarm() })
    }
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onReturn)
    return disarm
  }, [awaitingReturn, safeRefresh])

  // Signatories split into two visual rows:
  //   • Review row: Prepared By / Recommended By / Noted By (3 cols)
  //   • Approval row: Approved By × N (2 cols, right-aligned)
  // Anything outside those two role buckets falls into the review row.
  const reviewSigs: PromotionOrderSignatory[] = []
  const approvalSigs: PromotionOrderSignatory[] = []
  for (const s of data.signatories) {
    if (/^approved\b/i.test(s.role_label)) approvalSigs.push(s)
    else reviewSigs.push(s)
  }

  return (
    <div className="min-h-dvh bg-gray-100">
      {/* Toolbar — hidden on print */}
      <div className="bg-white border-b border-gray-200 px-6 py-3 flex items-center justify-between sticky top-0 z-10 no-print">
        <h1 className="text-sm font-semibold text-gray-700">Promotion Order — {data.detachmentName}</h1>
        <div className="flex gap-2 items-center flex-wrap justify-end">
          {clusterControl && <ClusterPicker control={clusterControl} />}
          {dateControl && (
            <label className="flex items-center gap-1.5 text-xs text-gray-500 mr-1">
              Order date
              <input
                type="date"
                value={draft}
                min={`${PROMOTION_ORDER_MIN_YEAR}-01-01`}
                max={`${PROMOTION_ORDER_MAX_YEAR}-12-31`}
                disabled={pending || dateControl.readOnly}
                onChange={(e) => onDateInput(e.target.value)}
                onBlur={(e) => flushDate(e.currentTarget)}
                onKeyDown={(e) => { if (e.key === 'Enter') flushDate(e.currentTarget) }}
                className="border border-slate-300 rounded px-2 py-1 text-xs text-slate-700 disabled:opacity-60"
              />
              {savedHint && <span role="status" className="text-[11px] text-slate-500">{savedHint}</span>}
              {dateControl.persist && data.dateRaw === null && (
                <span className="text-[11px] text-slate-500">Using today&apos;s date — not saved as this site&apos;s default.</span>
              )}
            </label>
          )}
          {!dateControl && dateSourceHref && data.dateRaw === null && (
            <span className="text-[11px] text-slate-500 mr-1">
              Using today&apos;s date — set the Promotion Order date on the{' '}
              <a
                href={dateSourceHref}
                target="_blank"
                rel="noreferrer"
                onClick={() => setAwaitingReturn((n) => n + 1)}
                className="underline hover:text-slate-700"
              >
                supervisor&apos;s profile
              </a>
              .
            </span>
          )}
          {isEmpty && <span role="status" className="text-[11px] text-amber-700 mr-1">{emptyReason}</span>}
          <span className="text-xs text-gray-500 mr-1">
            Tip: <kbd className="px-1 border rounded"><ModKey then="P" /></kbd> also prints.
          </span>
          <AppWindowPrintTip className="mr-1" />
          <a
            href={editSignatoriesHref}
            target="_blank"
            rel="noreferrer"
            onClick={() => setAwaitingReturn((n) => n + 1)}
            className="px-3 py-1.5 bg-white border border-slate-300 text-slate-700 text-xs font-medium rounded hover:bg-slate-50"
          >
            Edit signatories
          </a>
          {actionsDisabled ? (
            <a
              role="link"
              aria-disabled="true"
              className="px-3 py-1.5 bg-white border border-slate-200 text-slate-400 text-xs font-medium rounded cursor-not-allowed"
            >
              Download PDF
            </a>
          ) : (
            <a
              href={downloadHref}
              className="px-3 py-1.5 bg-white border border-slate-300 text-slate-700 text-xs font-medium rounded hover:bg-slate-50"
            >
              Download PDF
            </a>
          )}
          <button
            type="button"
            onClick={printNow}
            disabled={actionsDisabled}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-xs font-semibold rounded hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-blue-600"
          >
            <Printer className="h-3.5 w-3.5" aria-hidden />
            Print
          </button>
        </div>
      </div>

      {/* Sheet — A4 ratio with a 12mm framing border */}
      <article ref={sheetRef} className="po-sheet print-root relative mx-auto my-6 bg-white shadow print:shadow-none print:my-0 max-w-[800px] text-[12px] leading-[1.55] text-black">
        {/* Frame */}
        <div className="border border-slate-300 m-3 px-12 py-10 print:m-2 print:px-10 print:py-8 relative">
          {/* A. Letterhead — official banner */}
          <header className="pb-3 border-b border-slate-300">
            <Image
              src="/letterhead-banner.png"
              alt="Eaglewatch Security Services"
              width={2804}
              height={306}
              className="w-full h-auto"
              priority
            />
            <p className="mt-1 text-center text-[9.5px] text-slate-600">
              Email: eaglewatch9002@eaglewatch.ph
            </p>
          </header>

          {/* Double-rule under letterhead */}
          <div className="mt-1 border-t border-slate-900" aria-hidden />

          {/* C. Title */}
          <div className="mt-4 mb-3 text-center">
            <h1 className="text-[15px] font-extrabold tracking-[0.04em] inline-block pb-1 border-b-2 border-slate-900">
              PROMOTION / REITERATION OF POSITION-RANK
            </h1>
          </div>

          {/* D. Header info card */}
          <section className="mb-3 rounded-md border border-slate-200 bg-slate-50/60">
            <dl className="divide-y divide-slate-200">
              <Row label="Detachment" value={data.detachmentName} />
              <Row label="Location" value={data.location} />
              <Row label="Date" value={data.date} />
            </dl>
          </section>

          {/* Body paragraph */}
          <p className="mb-3 text-justify text-slate-800">
            This is to officially announce the transient promotion and/or reiteration of
            the following personnel to the indicated position opposite their names.
            Please accord the following respect to the designated officer/s. This order
            is effective as dated above and supersedes all other instructions and/or
            orders.
          </p>

          {/* E. Table */}
          <table className="w-full mb-6 text-left border-collapse">
            <colgroup>
              <col className="w-[36px]" />
              <col className="w-[34%]" />
              <col className="w-[23%]" />
              <col className="w-[20%]" />
              <col className="w-auto" />
            </colgroup>
            <thead>
              <tr className="bg-slate-100 border-b-2 border-slate-900 text-[11px] uppercase tracking-wide">
                <th className="py-1.5 px-2 font-bold">#</th>
                <th className="py-1.5 px-2 font-bold">Name</th>
                <th className="py-1.5 px-2 font-bold">Position</th>
                <th className="py-1.5 px-2 font-bold">Start Date</th>
                <th className="py-1.5 px-2 font-bold text-right">Allowance</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-4 text-center text-slate-400">
                    {emptyReason}
                  </td>
                </tr>
              ) : data.rows.map((r, i) => (
                <tr
                  key={r.employee_id}
                  className={i % 2 === 1 ? 'bg-slate-50/70' : ''}
                >
                  <td className="py-1 px-2 text-slate-500 font-mono tabular-nums">{i + 1}</td>
                  <td className="py-1 px-2">{r.name}</td>
                  <td className="py-1 px-2">{r.label}</td>
                  <td className="py-1 px-2 tabular-nums text-slate-600">{formatShortDate(r.start_date)}</td>
                  <td className="py-1 px-2 text-right tabular-nums">
                    {formatAllowance(r.allowance_raw)}
                  </td>
                </tr>
              ))}
              {data.rows.length > 0 && (
                <tr className="border-t border-slate-900">
                  <td colSpan={5} className="h-0" />
                </tr>
              )}
            </tbody>
          </table>

          {/* F. Signature blocks */}
          <section className="po-signatures mt-5 space-y-5">
            {reviewSigs.length > 0 && (
              <div className="grid grid-cols-3 gap-x-6">
                {reviewSigs.map((s, i) => (
                  <SignatureLine key={`r-${i}`} role={s.role_label} name={s.name} title={s.title} />
                ))}
              </div>
            )}
            {approvalSigs.length > 0 && (
              <div className="grid grid-cols-2 gap-x-6 max-w-[66%] ml-auto">
                {approvalSigs.map((s, i) => (
                  <SignatureLine key={`a-${i}`} role={s.role_label} name={s.name} title={s.title} />
                ))}
              </div>
            )}
          </section>

          {/* G. Footer */}
          <footer className="mt-6 pt-2 border-t border-slate-300 flex items-end justify-between text-[8.5px] text-slate-500">
            <div>
              <p className="font-semibold tracking-wide uppercase">Official — Internal Use Only</p>
              <p>Generated {data.generatedAt}</p>
            </div>
            <div className="text-right">
              <p className="font-mono">{data.referenceNumber}</p>
            </div>
          </footer>
        </div>
      </article>

      <style>{`
        /* Isolation from the app chrome is the shared .print-root rule in
           app/globals.css; this block is the order sheet's own print layout.
           The page counter lives in the page margin — the in-sheet footer sits
           once at the end, so it cannot say which page it is on. Margin boxes
           need Chrome/Edge 131+; other browsers print without the counter. */
        @page {
          size: A4 portrait;
          margin: 10mm 10mm 12mm;
          @bottom-right {
            content: "Page " counter(page) " of " counter(pages);
            font-family: ui-monospace, monospace;
            font-size: 8pt;
            color: #64748b;
          }
        }
        @media print {
          html, body { background: white !important; }
          .print-root {
            max-width: 100% !important;
            margin: 0 !important;
            box-shadow: none !important;
            /* Browsers drop background colours on print by default — keep the
               table header band and zebra rows the way they read on screen. */
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .print-root tr { break-inside: avoid; }
          .print-root .po-signatures { break-inside: avoid; }
        }
      `}</style>
    </div>
  )
}

function ClusterPicker({ control }: { control: ClusterControl }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(() => new Set(control.selectedIds))

  const total = control.siblings.length + 1 // + this site
  const selectedCount = checked.size + 1

  function toggle(id: string) {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function apply() {
    const ids = [control.selfId, ...control.siblings.filter((s) => checked.has(s.id)).map((s) => s.id)]
    const dateQS = control.dateParam ? `date=${control.dateParam}` : ''
    const href =
      ids.length <= 1
        ? dateQS
          ? `${control.basePath}?${dateQS}`
          : control.basePath
        : `${control.basePath}?dets=${ids.join(',')}${dateQS ? `&${dateQS}` : ''}`
    setOpen(false)
    router.push(href)
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1.5 text-xs text-slate-600 border border-slate-300 rounded px-2 py-1 hover:bg-slate-50"
        title={`Merge sibling sites under ${control.dcName} onto this sheet`}
      >
        <Layers className="h-3.5 w-3.5" />
        Sites {selectedCount}/{total}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} aria-hidden />
          <div className="absolute right-0 mt-1 z-30 w-72 bg-white border border-slate-200 rounded-md shadow-lg p-2 text-left">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 px-1 pb-1">
              Sites under {control.dcName}
            </p>
            <label className="flex items-center gap-2 px-1 py-1 text-xs text-slate-400">
              <input type="checkbox" checked disabled className="rounded border-slate-300" />
              This site · always included
            </label>
            <div className="max-h-56 overflow-y-auto">
              {control.siblings.map((s) => (
                <label
                  key={s.id}
                  className="flex items-center gap-2 px-1 py-1 text-xs text-slate-700 cursor-pointer hover:bg-slate-50 rounded"
                >
                  <input
                    type="checkbox"
                    checked={checked.has(s.id)}
                    onChange={() => toggle(s.id)}
                    className="rounded border-slate-300"
                  />
                  <span className="truncate">{s.name}</span>
                </label>
              ))}
            </div>
            <div className="flex items-center justify-between pt-2 mt-1 border-t border-slate-100">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setChecked(new Set(control.siblings.map((s) => s.id)))}
                  className="text-[11px] text-blue-600 hover:underline"
                >
                  All
                </button>
                <button
                  type="button"
                  onClick={() => setChecked(new Set())}
                  className="text-[11px] text-slate-500 hover:underline"
                >
                  This site only
                </button>
              </div>
              <button
                type="button"
                onClick={apply}
                className="text-[11px] font-semibold bg-blue-600 text-white px-2.5 py-1 rounded hover:bg-blue-700"
              >
                Apply
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline px-3 py-1.5">
      <dt className="w-28 font-semibold text-slate-700">{label}</dt>
      <dd className="flex-1 text-slate-900">{value}</dd>
    </div>
  )
}

function SignatureLine({ role, name, title }: { role: string; name: string; title: string }) {
  return (
    <div>
      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-600 mb-8">
        {role}:
      </p>
      <div className="border-b border-slate-900" />
      <p className="text-[11.5px] font-semibold text-slate-900 mt-1">{name}</p>
      <p className="text-[9.5px] text-slate-600">{title}</p>
    </div>
  )
}
