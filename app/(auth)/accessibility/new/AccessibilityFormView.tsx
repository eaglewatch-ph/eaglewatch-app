'use client'

import { useId, useState, type ReactNode } from 'react'
import ModeOfTransportationInput from '@/components/ModeOfTransportationInput'
import TravelTimePair from '@/components/TravelTimePair'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import type { ManagedOption } from '@/lib/option-lists/types'
import { DEFAULT_FORM_SETTINGS, type AccessibilityFormSettings, type FormFieldKey } from '@/lib/accessibility/form-settings'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { OwnOpenCase } from '@/lib/accessibility/address-check/guard-case'
import { NOTICE_CLOSING, addressOnFileLine } from '@/lib/accessibility/address-check/own-case-text'
import { addressText } from '@/lib/accessibility/address-check/types'

export type Employee = {
  id: string
  full_name: string | null
  guard_code: string | null
  contact_number: string | null
  civil_status: string | null
  street: string | null
  barangay: string | null
  city: string | null
  mode_of_transportation: string | null
  travel_time_to_detachment: string | null
  travel_time_home: string | null
  children_visit_frequency: string | null
  spouse_visit_frequency: string | null
}

// Split in two (not one shared const) because a native <select> needs
// TAP_SELECT_ALWAYS (h-11), never TAP_ALWAYS (min-h) — WebKit ignores
// min-height on a select and discards its padding.
const inputCls =
  `w-full text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`
const selectCls =
  `w-full text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_SELECT_ALWAYS}`

export const CIVIL_STATUS_OPTIONS = [
  { value: 'single',    label: 'Single' },
  { value: 'married',   label: 'Married' },
  { value: 'widowed',   label: 'Widowed' },
  { value: 'separated', label: 'Separated' },
  { value: 'divorced',  label: 'Divorced' },
] as const

/**
 * The guard accessibility form as a pure view of the admin-editable settings. The guard page wraps it with the submit action; the
 * admin Form tab renders the SAME component with `preview` so what the admin sees is exactly what guards see.
 */
export default function AccessibilityFormView({
  employee,
  settings,
  cityOptions,
  cityDegraded,
  nextPath,
  formAction,
  isPending = false,
  errorText,
  preview = false,
  ownCase = null,
}: {
  employee: Employee
  settings: AccessibilityFormSettings
  /** The shared City list (guard session, no counts). Empty is fine: the field
   *  still takes a typed city. */
  cityOptions: ManagedOption[]
  cityDegraded: boolean
  /** Where the accessibility gate intercepted this guard, already validated
   *  server-side. Carried through the submit so filing returns them to the
   *  page they actually asked for. */
  nextPath?: string | null
  formAction?: (formData: FormData) => void
  isPending?: boolean
  errorText?: string
  /** The admin Form tab: nothing is submitted, the button is disabled and says so. */
  preview?: boolean
  /** HR has an OPEN address case for this guard: the notice shows, and the three address fields are plain text (nothing to post) until HR rules. */
  ownCase?: OwnOpenCase | null
}) {
  const [civil, setCivil] = useState<string>(employee.civil_status ?? '')
  const f = settings.fields
  const show = (k: FormFieldKey) => f[k].status !== 'hidden'
  const req = (k: FormFieldKey) => f[k].status === 'required'
  const showChildren = show('children_visit_frequency') && (civil === 'married' || civil === 'separated')
  const showSpouse = show('spouse_visit_frequency') && civil === 'married'
  const showAddress = show('address_line_1') || show('address_line_2') || show('city') || show('mode_of_transportation')
  const showTravel = show('travel_time_to_detachment') || show('travel_time_home')
  const contactId = useId()
  const civilId = useId()
  const childrenId = useId()
  const spouseId = useId()
  const line1Id = useId()
  const line2Id = useId()
  const cityId = useId()

  // The box's own placeholder vanishes once a saved answer is filled in, so help the admin wrote (anything but the built-in hint) also shows as a visible
  // line under the label, linked to the control; the built-in hints stay placeholder-only, so the default form looks as before.
  const helpText = (k: FormFieldKey) => (f[k].help !== DEFAULT_FORM_SETTINGS.fields[k].help ? f[k].help : '')
  const helpLine = (k: FormFieldKey, controlId: string): ReactNode =>
    helpText(k) ? <p id={`${controlId}-help`} className="mb-1 text-xs text-gray-500">{helpText(k)}</p> : null
  const describedBy = (k: FormFieldKey, controlId: string) => (helpText(k) ? `${controlId}-help` : undefined)

  const label = (k: FormFieldKey, htmlFor?: string): ReactNode => (
    <label htmlFor={htmlFor} className="block text-sm font-medium text-gray-700 mb-1">
      {f[k].label} {req(k) && <span className="text-red-500">*</span>}
    </label>
  )

  return (
    <div className={preview ? 'bg-gray-50 py-6 px-4 rounded-xl' : 'min-h-dvh bg-gray-50 py-6 px-4'}>
      <div className="max-w-md mx-auto bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <h1 className="text-xl font-bold text-gray-900 mb-1">{settings.title}</h1>
        {settings.intro && <p className="text-sm text-gray-500 mb-1">{settings.intro}</p>}
        <p className="text-xs text-gray-400 mb-6">
          {employee.full_name ?? 'Your record'}
          {employee.guard_code ? ` · Guard Code ${employee.guard_code}` : ''}
        </p>

        {ownCase && (
          <div role="status" className="mb-4 space-y-1 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
            <p className="font-semibold">
              Your address update on <PhtDate instant={ownCase.submittedOn} /> was flagged by your supervisor.
            </p>
            <p>Reason: {ownCase.reasonLabel}</p>
            <p className="break-words">{addressOnFileLine(ownCase.outcome, ownCase.addressOnFile)}</p>
            <p>{NOTICE_CLOSING}</p>
          </div>
        )}

        <form
          action={preview ? undefined : formAction}
          onSubmit={preview ? (e) => e.preventDefault() : undefined}
          className="space-y-4"
        >
          <input type="hidden" name="employee_id" value={employee.id} />
          {nextPath && <input type="hidden" name="next" value={nextPath} />}
          {ownCase && <input type="hidden" name="address_locked" value="1" />}

          {show('contact_number') && (
            <div>
              {label('contact_number', contactId)}
              {helpLine('contact_number', contactId)}
              <input
                id={contactId}
                type="tel"
                name="contact_number"
                required={req('contact_number')}
                defaultValue={employee.contact_number ?? ''}
                placeholder={f.contact_number.help}
                aria-describedby={describedBy('contact_number', contactId)}
                className={inputCls}
              />
            </div>
          )}

          {show('civil_status') && (
            <div>
              {label('civil_status', civilId)}
              {f.civil_status.help && <p className="mb-1 text-xs text-gray-500">{f.civil_status.help}</p>}
              <select
                id={civilId}
                name="civil_status"
                required={req('civil_status')}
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
          )}

          {showChildren && (
            <div>
              {label('children_visit_frequency', childrenId)}
              {helpLine('children_visit_frequency', childrenId)}
              <input
                id={childrenId}
                type="text"
                name="children_visit_frequency"
                required={req('children_visit_frequency')}
                defaultValue={employee.children_visit_frequency ?? ''}
                placeholder={f.children_visit_frequency.help}
                aria-describedby={describedBy('children_visit_frequency', childrenId)}
                className={inputCls}
              />
            </div>
          )}

          {showSpouse && (
            <div>
              {label('spouse_visit_frequency', spouseId)}
              {helpLine('spouse_visit_frequency', spouseId)}
              <input
                id={spouseId}
                type="text"
                name="spouse_visit_frequency"
                required={req('spouse_visit_frequency')}
                defaultValue={employee.spouse_visit_frequency ?? ''}
                placeholder={f.spouse_visit_frequency.help}
                aria-describedby={describedBy('spouse_visit_frequency', spouseId)}
                className={inputCls}
              />
            </div>
          )}

          {showAddress && (
            <fieldset className="border border-gray-200 rounded-xl p-4 space-y-3">
              <legend className="text-sm font-semibold text-gray-700 px-2">Address</legend>

              {ownCase && (
                <div>
                  <p className="block text-sm font-medium text-muted-foreground mb-1">Address on file</p>
                  <p className="break-words text-sm text-foreground">{addressText(ownCase.addressOnFile)}</p>
                  <p className="mt-1 text-xs text-muted-foreground">You can&apos;t change your address while it is being reviewed. HR will unlock it when they finish.</p>
                </div>
              )}

              {!ownCase && show('address_line_1') && (
                <div>
                  {label('address_line_1', line1Id)}
                  {helpLine('address_line_1', line1Id)}
                  <input type="hidden" name="rendered_enc_address_line_1" value={encodeURIComponent(employee.street ?? '')} />
                  <input
                    id={line1Id}
                    type="text"
                    name="address_line_1"
                    required={req('address_line_1')}
                    defaultValue={employee.street ?? ''}
                    placeholder={f.address_line_1.help}
                aria-describedby={describedBy('address_line_1', line1Id)}
                    className={inputCls}
                  />
                </div>
              )}

              {!ownCase && show('address_line_2') && (
                <div>
                  {label('address_line_2', line2Id)}
                  {helpLine('address_line_2', line2Id)}
                  <input type="hidden" name="rendered_enc_address_line_2" value={encodeURIComponent(employee.barangay ?? '')} />
                  <input
                    id={line2Id}
                    type="text"
                    name="address_line_2"
                    required={req('address_line_2')}
                    defaultValue={employee.barangay ?? ''}
                    placeholder={f.address_line_2.help}
                aria-describedby={describedBy('address_line_2', line2Id)}
                    className={inputCls}
                  />
                </div>
              )}

              {!ownCase && show('city') && (
                <div>
                  {/* A sibling label + the picker's id, never a wrapping <label>: the popover is not portaled, so a wrapping
                      label would re-click the trigger and close it (R-LABEL). */}
                  {label('city', cityId)}
                  {helpLine('city', cityId)}
                  {/* Guards pick or type; they cannot add to or manage the list (admin gate).
                      The report's trigger adds a new typed city to the shared list on save. */}
                  <input type="hidden" name="rendered_enc_city" value={encodeURIComponent(employee.city ?? '')} />
                  <OptionListCombobox listKey="city" id={cityId} name="city" required={req('city')} ariaLabel={f.city.label}
                    placeholder={f.city.help} describedBy={describedBy('city', cityId)} defaultValue={employee.city ?? ''}
                    options={cityOptions} allowFreeText degraded={cityDegraded} />
                </div>
              )}

              {show('mode_of_transportation') && (
                <ModeOfTransportationInput
                  name="mode_of_transportation"
                  defaultValue={employee.mode_of_transportation ?? ''}
                  required={req('mode_of_transportation')}
                  label={f.mode_of_transportation.label}
                  help={f.mode_of_transportation.help}
                />
              )}
            </fieldset>
          )}

          {showTravel && (
            <fieldset className="border border-gray-200 rounded-xl p-4 space-y-4">
              <legend className="text-sm font-semibold text-gray-700 px-2">Travel Time</legend>
              <TravelTimePair
                toName="travel_time_to_detachment"
                homeName="travel_time_home"
                toDefault={employee.travel_time_to_detachment}
                homeDefault={employee.travel_time_home}
                showTo={show('travel_time_to_detachment')}
                showHome={show('travel_time_home')}
                toRequired={req('travel_time_to_detachment')}
                homeRequired={req('travel_time_home')}
                toLabel={f.travel_time_to_detachment.label}
                homeLabel={f.travel_time_home.label}
                toHelp={f.travel_time_to_detachment.help}
                homeHelp={f.travel_time_home.help}
              />
            </fieldset>
          )}

          {errorText && (
            <p className="text-sm text-red-600 font-medium bg-red-50 border border-red-200 rounded-lg px-4 py-3">
              {errorText}
            </p>
          )}

          <button
            type="submit"
            disabled={isPending || preview}
            className={`w-full py-3 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
          >
            {isPending ? 'Submitting…' : settings.submitLabel}
          </button>
          {preview && <p className="text-xs text-amber-700 text-center font-medium">Preview — not saved</p>}
          <p className="text-xs text-gray-400 text-center">
            We&apos;ll record this submission and ask you to confirm again in 15 days.
          </p>
        </form>
      </div>
    </div>
  )
}
