'use client'

// The McDo part of the SA approve step (plan Task 10, spec 6.1): the status the form will carry, the McDo type for a held
// type, the McDo store the report will go to and the one-line colour hint. Approval is never blocked by these fields:
// left alone they mean "use the rules". Non-McDo reports get no preview and render nothing.
import { useId, useState } from 'react'
import { COLOUR_HINTS } from '@/lib/mcdo-form/colour-hints'
import { MCDO_STATUSES, type McdoStatus } from '@/lib/mcdo-form/types'
import type { ApprovePreview } from '@/lib/mcdo-form/approve-preview'
import { cn } from '@/lib/utils'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'

export type McdoApproveChoice = { status: McdoStatus | null; mcdoType: string | null }

export const NO_MCDO_CHOICE: McdoApproveChoice = { status: null, mcdoType: null }

/** What the fields start as: no status pick (the rule decides) and, for a held type, the AI's suggestion. */
export function initialMcdoChoice(preview: ApprovePreview | null): McdoApproveChoice {
  if (!preview?.heldType || preview.franchise) return NO_MCDO_CHOICE
  return { status: null, mcdoType: preview.aiSuggestedType }
}

/** Add the choice to the approve action's form data; unset fields are left out so the rule default applies. */
export function applyMcdoChoice(fd: FormData, choice: McdoApproveChoice): void {
  if (choice.status) fd.set('mcdo_status', choice.status)
  if (choice.mcdoType) fd.set('mcdo_type', choice.mcdoType)
}

const selectCls = cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50')

export default function McdoApproveFields({
  preview,
  bulk = false,
  onChange,
  disabled = false,
  value,
}: {
  preview: ApprovePreview | null
  bulk?: boolean
  /** Bulk only: lets the parent own the picked status (e.g. to reset it when the selection clears). */
  value?: McdoStatus | null
  onChange?: (choice: McdoApproveChoice) => void
  disabled?: boolean
}) {
  const uid = useId()
  const [choice, setChoice] = useState<McdoApproveChoice>(() => initialMcdoChoice(preview))
  // The status select shows the rule default until the SA changes it; picking the default again means "let the rule decide".
  const [statusValue, setStatusValue] = useState<string>(bulk ? '' : (preview?.defaultStatus ?? ''))

  if (!bulk && !preview) return null

  function update(next: McdoApproveChoice) {
    setChoice(next)
    onChange?.(next)
  }
  function onStatus(value: string) {
    setStatusValue(value)
    const status = (MCDO_STATUSES as readonly string[]).includes(value) && value !== preview?.defaultStatus ? (value as McdoStatus) : null
    update({ ...choice, status })
  }

  if (bulk) {
    const shown = value === undefined ? statusValue : (value ?? '')
    return (
      <div className="space-y-1" data-testid="mcdo-approve-bulk">
        <label htmlFor={`${uid}-status`} className="block text-xs font-medium text-gray-500">McDo status for all selected</label>
        <select id={`${uid}-status`} className={selectCls} disabled={disabled} value={shown} onChange={(e) => onStatus(e.target.value)}>
          <option value="">Per the rules (default)</option>
          {MCDO_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
    )
  }

  const p = preview as ApprovePreview
  if (p.franchise) {
    return (
      <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3" data-testid="mcdo-approve-fields">
        <p className="text-xs font-semibold text-gray-700">Sent to McDo&apos;s form</p>
        <p className="text-xs text-gray-600">Franchise store: this report will not be sent to McDo</p>
      </div>
    )
  }
  const hint = p.colour ? COLOUR_HINTS[p.colour] : ''
  return (
    <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3" data-testid="mcdo-approve-fields">
      <p className="text-xs font-semibold text-gray-700">Sent to McDo&apos;s form</p>
      <p className="text-xs text-gray-600">
        {p.store
          ? `Goes to ${[p.store.code, p.store.name].filter(Boolean).join(' · ')}`
          : p.roving
            ? 'Roving post: store not picked — will be held. Pick the store above.'
            : 'Not linked to a McDo store — will be held'}
      </p>
      <div className="space-y-1">
        <label htmlFor={`${uid}-status`} className="block text-xs font-medium text-gray-500">McDo status of incident</label>
        <select id={`${uid}-status`} className={selectCls} disabled={disabled} value={statusValue} onChange={(e) => onStatus(e.target.value)}>
          {MCDO_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      {p.heldType && (
        <div className="space-y-1">
          <label htmlFor={`${uid}-type`} className="block text-xs font-medium text-gray-500">McDo incident type</label>
          <select id={`${uid}-type`} className={selectCls} disabled={disabled} value={choice.mcdoType ?? ''}
            onChange={(e) => update({ ...choice, mcdoType: e.target.value || null })}>
            <option value="">— Choose later (held until picked) —</option>
            {p.typeChoices.map((g) => g.choices.map((c) => <option key={`${g.colour}:${c}`} value={c}>{c}</option>))}
          </select>
          {p.aiSuggestedType && <p className="text-[11px] text-gray-500">The AI suggests the type shown; change it if it is wrong.</p>}
        </div>
      )}
      {hint && <p className="text-[11px] text-gray-500">{hint}</p>}
    </div>
  )
}
