'use client'

import { useActionState, useId, useState } from 'react'
import Link from 'next/link'
import ModeOfTransportationInput from '@/components/ModeOfTransportationInput'
import TravelTimePair from '@/components/TravelTimePair'
import { cn } from '@/lib/utils'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { updateAccessibilityReport } from '../../actions'

type Report = {
  id: string
  submitted_at: string
  contact_number: string | null
  civil_status: string | null
  address_line_1: string | null
  address_line_2: string | null
  city: string | null
  mode_of_transportation: string | null
  travel_time_to_detachment: string | null
  travel_time_home: string | null
  children_visit_frequency: string | null
  spouse_visit_frequency: string | null
}

// Split from a single shared constant on purpose: a native <select> ignores
// min-height in WebKit and needs TAP_SELECT_MD (h-11), never the min-height
// family the inputs take — appending a TAP_* to one shared string would give
// one of the two the wrong constant.
const FIELD_LOOK =
  'w-full rounded-md border border-input bg-background px-3 py-2.5 text-base shadow-xs md:text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'
const inputCls = cn(TAP_MD, FIELD_LOOK)
const selectCls = cn(TAP_SELECT_MD, FIELD_LOOK)
const labelCls = 'mb-1 block text-sm font-medium text-foreground'

const CIVIL_STATUS_OPTIONS = [
  { value: 'single',    label: 'Single' },
  { value: 'married',   label: 'Married' },
  { value: 'widowed',   label: 'Widowed' },
  { value: 'separated', label: 'Separated' },
  { value: 'divorced',  label: 'Divorced' },
] as const

function fmt(iso: string): string {
  const d = new Date(iso)
  return `${d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' })} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })}`
}

export default function EditAccessibilityForm({
  report,
  cityOptions,
  cityPerms,
  cityDegraded,
}: {
  report: Report
  cityOptions: ManagedOption[]
  cityPerms: OptionListPerms
  cityDegraded: boolean
}) {
  const [state, formAction, isPending] = useActionState(updateAccessibilityReport, {})
  // A City picker write (add / rename / merge / undo) in flight: Save waits, or the old city is submitted.
  const [cityBusy, setCityBusy] = useState(false)
  const [civil, setCivil] = useState<string>(report.civil_status ?? '')
  const line1Id = useId()
  const line2Id = useId()
  const cityId = useId()
  const showChildren = civil === 'married' || civil === 'separated'
  const showSpouse = civil === 'married'

  return (
    <form action={formAction} className="space-y-4 rounded-lg border bg-card p-4 md:p-5">
      <input type="hidden" name="id" value={report.id} />

      <div>
        <label className={labelCls}>Time &amp; Date Submitted</label>
        <input
          type="text"
          value={fmt(report.submitted_at)}
          readOnly
          disabled
          className={cn(inputCls, 'cursor-not-allowed bg-muted text-muted-foreground')}
        />
        <p className="mt-1 text-xs text-muted-foreground">Submission timestamp is locked.</p>
      </div>

      <div>
        <label className={labelCls}>
          Contact Number <span className="text-danger-fg">*</span>
        </label>
        <input type="tel" name="contact_number" required defaultValue={report.contact_number ?? ''} className={inputCls} />
      </div>

      <div>
        <label className={labelCls}>
          Civil Status <span className="text-danger-fg">*</span>
        </label>
        <select
          name="civil_status"
          required
          value={civil}
          onChange={(e) => setCivil(e.target.value)}
          className={selectCls}
        >
          <option value="">---------</option>
          {CIVIL_STATUS_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      </div>

      {showChildren && (
        <div>
          <label className={labelCls}>
            Gaano kadalas nakikita ang mga anak? <span className="text-danger-fg">*</span>
          </label>
          <input
            type="text"
            name="children_visit_frequency"
            required={showChildren}
            defaultValue={report.children_visit_frequency ?? ''}
            placeholder="e.g. Araw-araw, Lingguhan, Buwanan"
            className={inputCls}
          />
        </div>
      )}

      {showSpouse && (
        <div>
          <label className={labelCls}>
            Gaano kadalas nakikita ang asawa? <span className="text-danger-fg">*</span>
          </label>
          <input
            type="text"
            name="spouse_visit_frequency"
            required={showSpouse}
            defaultValue={report.spouse_visit_frequency ?? ''}
            placeholder="e.g. Araw-araw, Lingguhan, Buwanan"
            className={inputCls}
          />
        </div>
      )}

      <fieldset className="space-y-3 rounded-lg border p-4">
        <legend className="px-2 text-sm font-semibold text-foreground">Address</legend>
        <div>
          <label htmlFor={line1Id} className={labelCls}>Line 1 <span className="text-danger-fg">*</span></label>
          <input id={line1Id} type="text" name="address_line_1" required defaultValue={report.address_line_1 ?? ''} className={inputCls} />
        </div>
        <div>
          <label htmlFor={line2Id} className={labelCls}>Line 2</label>
          <input id={line2Id} type="text" name="address_line_2" defaultValue={report.address_line_2 ?? ''} className={inputCls} />
        </div>
        <div>
          {/* A sibling label + the picker's id, never a wrapping <label>: the popover is not portaled, so a wrapping
              label would re-click the trigger and close it (R-LABEL). */}
          <label htmlFor={cityId} className={labelCls}>City <span className="text-danger-fg">*</span></label>
          {/* A non-admin original submitter can edit too: no add/manage there, so they get free text. */}
          <OptionListCombobox listKey="city" id={cityId} name="city" required ariaLabel="City"
            placeholder="Type or pick a city" defaultValue={report.city ?? ''} options={cityOptions}
            boundRecord={{ table: 'accessibility_reports', id: report.id }}
            canAdd={cityPerms.canAdd} canManage={cityPerms.canManage} allowFreeText={!cityPerms.canAdd}
            degraded={cityDegraded} onBusyChange={setCityBusy} />
        </div>
        <ModeOfTransportationInput
          name="mode_of_transportation"
          defaultValue={report.mode_of_transportation ?? ''}
          required
        />
      </fieldset>

      <fieldset className="space-y-4 rounded-lg border p-4">
        <legend className="px-2 text-sm font-semibold text-foreground">Travel Time</legend>
        <TravelTimePair
          toName="travel_time_to_detachment"
          homeName="travel_time_home"
          toDefault={report.travel_time_to_detachment}
          homeDefault={report.travel_time_home}
          required
        />
      </fieldset>

      {state?.error && (
        <Alert variant="destructive" className="flex items-center gap-3">
          <AlertDescription className="min-w-0 flex-1 break-words font-medium text-danger-fg">{state.error}</AlertDescription>
        </Alert>
      )}

      <div className="flex gap-3">
        <Button type="submit" disabled={isPending || cityBusy} className={cn(TAP_MD, 'flex-1')}>
          {isPending ? 'Saving…' : 'Save changes'}
        </Button>
        <Link
          href={`/dashboard/admin/deployment/accessibility/${report.id}`}
          className={cn(TAP_MD, 'inline-flex items-center px-4 py-2.5 text-sm text-muted-foreground hover:text-foreground')}
        >
          Cancel
        </Link>
      </div>
    </form>
  )
}
