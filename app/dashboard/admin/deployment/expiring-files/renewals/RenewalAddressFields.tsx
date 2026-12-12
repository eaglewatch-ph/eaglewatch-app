'use client'

// The address block of the renewal review: what the guard has on file, what the new document shows (four editable lines, the city from the managed
// city list; an approver who may add cities can add an unlisted one from the picker), and the approver's choice. Rendered in the Edit dialog, the scan-preview footer and
// the Decide dialog with the typed state held by the PARENT (keyed by submission id), exactly like RenewalCorrectionFields.
//
// Applying the new address needs the reviewer to have opened THIS submission's scan and ticked that it shows the address (plan R5): the checkbox
// stays disabled until the scan has been opened, and a scan that cannot be opened leaves only "keep the old address".
//
// `check` mode (F5): a pending address document whose uploader proposed nothing. The approver compares the scan with the address on file and either ticks
// "The address on the document matches" or types the address shown (typing drops the tick, ticking clears what was typed): the same scan gate applies.

import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { TriangleAlert } from 'lucide-react'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import type { ManagedOption } from '@/lib/option-lists/types'
import {
  ADDRESS_MATCHES_LABEL, ADDRESS_NONE_ON_FILE, hasAnyAddressText, type HomeAddress,
} from '@/lib/doc201/renewal-address'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { RenewalAddressDetail } from './address-actions'

export type AddressFormValue = { street: string; barangay: string; city: string; province: string }

export type AddressReviewState = {
  /** The submission this state belongs to: it is dropped when another row is opened (nothing carries over to the next guard). */
  submissionId: string
  /** Which opening of the review this is: a dismissed review that is opened again for the SAME submission gets a new one, so a callback from the old opening cannot land on it. */
  reviewToken: number
  detail: { status: 'loading' } | { status: 'error'; text: string } | { status: 'ready'; data: RenewalAddressDetail }
  choice: 'applied' | 'kept_old' | null
  value: AddressFormValue
  /** Has the reviewer opened THIS submission's scan in this session? `unavailable`: the preview could not be opened. */
  scan: 'unopened' | 'opened' | 'unavailable'
  scanChecked: boolean
  /** `check` mode: "The address on the document matches" is ticked (mutually exclusive with a typed address). */
  matchTick: boolean
}

export const EMPTY_ADDRESS_VALUE: AddressFormValue = { street: '', barangay: '', city: '', province: '' }

/** The proposal as form values; a city that is not in the managed list is left blank (the approver must pick a listed one). */
export function addressFormFromDetail(d: RenewalAddressDetail, cityOptions: ManagedOption[]): AddressFormValue {
  const key = (d.proposed.city ?? '').trim().toLowerCase()
  const listed = cityOptions.find((o) => o.label.trim().toLowerCase() === key)
  return { street: d.proposed.street ?? '', barangay: d.proposed.barangay ?? '', city: listed?.label ?? '', province: d.proposed.province ?? '' }
}

/**
 * May this state be sent? `check` mode: the opened scan, and either the match tick (with an address on file) or a typed address with a city.
 * Otherwise keep-old always; apply only with the opened scan, the tick and a listed city.
 */
export function addressDecisionReady(a: AddressReviewState | null): boolean {
  if (!a || a.detail.status !== 'ready') return false
  if (a.detail.data.mode === 'check') {
    if (a.scan !== 'opened') return false
    return a.matchTick ? hasAnyAddressText(a.detail.data.onFile) : a.value.city.trim() !== ''
  }
  if (!a.choice) return false
  if (a.choice === 'kept_old') return true
  return a.scan === 'opened' && a.scanChecked && a.value.city.trim() !== ''
}

export const SCAN_UNAVAILABLE_TEXT = 'Scan unavailable — change the address in the guard’s profile instead.'

function lines(a: HomeAddress): string {
  return [a.street, a.barangay, a.city, a.province].filter((p) => p && p.trim()).join(', ') || 'No address on file'
}

export default function RenewalAddressFields({
  idPrefix, state, onChange, onRetry, onOpenScan, cityOptions, cityDegraded, canAddCity = false, onCityBusyChange, applyLabel, keepLabel, scanBusy,
}: {
  /** Keeps input ids unique between the Edit dialog, the preview footer and the Decide dialog. */
  idPrefix: string
  state: AddressReviewState
  /** A patch, or (for a callback that may land late) an updater over the CURRENT state, applied only while the review opening `forReview` is still the held one. */
  onChange: (patch: Partial<AddressReviewState> | ((cur: AddressReviewState) => Partial<AddressReviewState>), forReview: number) => void
  onRetry: () => void
  /** Opens this submission's scan preview (the parent marks the scan opened once it has). Omitted where the scan is already on screen. */
  onOpenScan?: () => void
  cityOptions: ManagedOption[]
  cityDegraded: boolean
  /** The approver may add the printed city to the managed list from the picker (HR's employee form pattern); renaming/deleting stays off. */
  canAddCity?: boolean
  /** The city picker is saving a newly added city: the parent holds the decision until it lands. */
  onCityBusyChange?: (busy: boolean) => void
  applyLabel: string
  keepLabel: string
  scanBusy?: boolean
}) {
  if (state.detail.status === 'loading') return <p className="text-xs text-muted-foreground" role="status">Loading the address…</p>
  if (state.detail.status === 'error') {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-danger-fg" role="alert">
        <span>{state.detail.text}</span>
        <Button size="xs" variant="outline" className={TAP_MD} onClick={onRetry}>Retry</Button>
      </div>
    )
  }
  const d = state.detail.data
  // Every patch names the opening of the review it was made on: the parent drops it if that opening is no longer the held one.
  const change = (patch: Parameters<typeof onChange>[0]) => onChange(patch, state.reviewToken)
  // Any edit of the address drops the tick: it vouched for the value the reviewer saw, not for the one typed afterwards.
  const checking = d.mode === 'check'
  const set = (patch: Partial<AddressFormValue>) => change({ value: { ...state.value, ...patch }, scanChecked: false, matchTick: false })
  const inputCls = cn(TAP_MD, 'w-full rounded-md border border-input px-2 py-1.5 text-base md:text-sm')
  const addressInputs = () => (
    <div className="grid gap-2 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <Label htmlFor={`${idPrefix}-street`} className="text-xs text-muted-foreground">House no. / Street</Label>
        <input id={`${idPrefix}-street`} type="text" maxLength={200} value={state.value.street} className={inputCls}
          onChange={(e) => set({ street: e.target.value })} />
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-barangay`} className="text-xs text-muted-foreground">Barangay</Label>
        <input id={`${idPrefix}-barangay`} type="text" maxLength={100} value={state.value.barangay} className={inputCls}
          onChange={(e) => set({ barangay: e.target.value })} />
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-city`} className="text-xs text-muted-foreground">City (required)</Label>
        <OptionListCombobox listKey="city" id={`${idPrefix}-city`} ariaLabel="City" placeholder="— Select city —"
          options={cityOptions} value={state.value.city} 
          // A city add answers after an await: it must land on THIS review's CURRENT values (not the snapshot from when the add began), and only while this review is still the held one.
          onChange={(v) => change((cur) => ({ value: { ...cur.value, city: v }, scanChecked: false, matchTick: false }))}
          canAdd={canAddCity} canManage={false} degraded={cityDegraded} onBusyChange={onCityBusyChange} required />
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-province`} className="text-xs text-muted-foreground">Province</Label>
        <input id={`${idPrefix}-province`} type="text" maxLength={100} value={state.value.province} className={inputCls}
          onChange={(e) => set({ province: e.target.value })} />
      </div>
    </div>
  )
  const applying = state.choice === 'applied'
  const unavailable = state.scan === 'unavailable'
  const hasOnFile = hasAnyAddressText(d.onFile)
  if (checking) {
    return (
      <div className="flex flex-col gap-3 rounded-md border p-3" data-testid="renewal-address-review">
        <p className="text-xs font-semibold text-foreground">Check the address on the document</p>
        <div className="text-xs">
          <div className="text-xs font-medium text-muted-foreground">Address on file</div>
          <div className="text-foreground">{lines(d.onFile)}</div>
        </div>
        {unavailable && <p className="text-xs text-warning-fg" role="status">{SCAN_UNAVAILABLE_TEXT}</p>}
        {state.scan === 'unopened' && onOpenScan && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Open the scan to check the address before approving.</span>
            <Button size="xs" variant="outline" className={TAP_MD} disabled={scanBusy} onClick={onOpenScan}>
              {scanBusy ? 'Opening…' : 'View scan'}
            </Button>
          </div>
        )}
        <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm">
          {/* tap-ok: native checkbox inside a min-h-[44px] label that forwards the tap */}
          <input type="checkbox" className="size-4 accent-blue-600" checked={state.matchTick}
            disabled={state.scan !== 'opened' || !hasOnFile}
            onChange={(e) => change(e.target.checked
              ? { matchTick: true, scanChecked: false, value: EMPTY_ADDRESS_VALUE }
              : { matchTick: false })} />
          {ADDRESS_MATCHES_LABEL}
        </label>
        {!hasOnFile && <p className="text-xs text-muted-foreground" role="status">{ADDRESS_NONE_ON_FILE}</p>}
        <fieldset className="flex flex-col gap-2" disabled={unavailable}>
          <legend className="mb-1 text-xs font-medium text-muted-foreground">Or type the address shown on the document</legend>
          <p className="text-xs text-muted-foreground">If you type an address, approving replaces the address on file with it.</p>
          {addressInputs()}
        </fieldset>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3 rounded-md border p-3" data-testid="renewal-address-review">
      <p className="text-xs font-semibold text-foreground">{d.mode === 'correction' ? 'Address typed by the approver' : 'New address proposed'}</p>
      {d.changedSinceUpload && (
        <Alert role="status" className="border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="text-xs text-warning-fg-strong">The address on file changed since this was uploaded. Compare both before deciding.</AlertDescription>
        </Alert>
      )}
      <div className="text-xs">
        <div className="text-xs font-medium text-muted-foreground">Address on file</div>
        <div className="text-foreground">{lines(d.onFile)}</div>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">Address on the document</legend>
        {addressInputs()}
        {d.proposed.city && !state.value.city && (
          <p className="text-xs text-muted-foreground">
            {cityDegraded
              ? `The city list could not be loaded, so the city on the document (${d.proposed.city}) was not matched: reload the page, then pick it.`
              : `The ${d.mode === 'correction' ? 'approver' : 'uploader'} typed "${d.proposed.city}", which is not in the city list: pick the matching listed city.`}
          </p>
        )}
      </fieldset>
      <div role="radiogroup" aria-label="What to do with the new address" className="flex flex-col gap-1.5">
        <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm">
          {/* tap-ok: native radio inside a min-h-[44px] label that forwards the tap */}
          <input type="radio" name={`${idPrefix}-choice`} className="size-4 accent-blue-600" checked={applying}
            disabled={unavailable} onChange={() => change({ choice: 'applied' })} />
          {applyLabel}
        </label>
        <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm">
          {/* tap-ok: native radio inside a min-h-[44px] label that forwards the tap */}
          <input type="radio" name={`${idPrefix}-choice`} className="size-4 accent-blue-600" checked={state.choice === 'kept_old'}
            onChange={() => change({ choice: 'kept_old', scanChecked: false })} />
          {keepLabel}
        </label>
      </div>
      {unavailable && <p className="text-xs text-warning-fg" role="status">{SCAN_UNAVAILABLE_TEXT}</p>}
      {applying && !unavailable && (
        <div className="flex flex-col gap-1.5">
          {state.scan === 'unopened' && onOpenScan && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">Open the scan to check the address before applying it.</span>
              <Button size="xs" variant="outline" className={TAP_MD} disabled={scanBusy} onClick={onOpenScan}>
                {scanBusy ? 'Opening…' : 'View scan'}
              </Button>
            </div>
          )}
          <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm">
            {/* tap-ok: native checkbox inside a min-h-[44px] label that forwards the tap */}
            <input type="checkbox" className="size-4 accent-blue-600" checked={state.scanChecked} disabled={state.scan !== 'opened'}
              onChange={(e) => change({ scanChecked: e.target.checked })} />
            The scan shows this address
          </label>
        </div>
      )}
    </div>
  )
}
