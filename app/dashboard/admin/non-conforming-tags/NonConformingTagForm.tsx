'use client'

import { useActionState, useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Panel } from '@/components/ui/panel'
import { Textarea } from '@/components/ui/textarea'
import type { ManagedOption } from '@/lib/option-lists/types'
import NctLabelCombobox from './NctLabelCombobox'

interface NonConformingTagFormProps {
  action: (prevState: { error?: string }, formData: FormData) => Promise<{ error?: string }>
  guard: { id: string; full_name: string | null; guard_code: string | null }
  /** The ACTIVE labels (loadNctLabelOptions): id, text, tag count, lock flag, admin sort order. */
  labels: ManagedOption[]
  /** The list could not be loaded (an outage, not an empty list): the picker says so. */
  labelsDegraded?: boolean
  /** The tag's current label text, shown when its label is not among `labels` (turned off, or the list did not load). */
  currentLabelText?: string
  /**
   * May this viewer add / rename / merge / delete labels from the picker? Human-resources edit right AND an active
   * account (the inline actions run on the service key). Defaults to false so an unthreaded caller fails CLOSED.
   */
  canEditLabels?: boolean
  /** The tag being edited, so an undo that restores it can move the field with it. */
  tagId?: string
  defaultValues?: {
    label_id?: string | null
    target_date?: string | null
    action_taken?: string | null
    person_responsible?: string | null
    remarks?: string | null
    blocks_assignment_orders?: boolean | null
    tag_date?: string | null
  }
  taggedByLabel: string
  isEdit?: boolean
  /** Server-computed PHT calendar date (todayPHT()), used as the Tag Date
   *  fallback for a brand-new tag (no tag_date yet). Reading the clock here
   *  during render would let the server HTML and the device clock disagree
   *  and fail hydration (#418). */
  today: string
  /**
   * Human-resources edit right (classification axis), computed server-side by
   * the host page via canEditSection. createNonConformingTag /
   * updateNonConformingTag both pair requireSectionEdit('human-resources'), so
   * a read-only viewer would only ever get "Read-only access for your
   * classification" back from Submit.
   * Defaults to false so an unthreaded caller fails CLOSED.
   */
  canEdit?: boolean
}

function formatDateLong(iso: string | null | undefined): string {
  if (!iso) return ''
  // Use noon UTC so the date doesn't drift across timezones.
  const d = new Date(iso + 'T12:00:00Z')
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

export default function NonConformingTagForm({
  action,
  guard,
  labels,
  labelsDegraded = false,
  currentLabelText,
  canEditLabels = false,
  tagId,
  defaultValues = {},
  taggedByLabel,
  isEdit = false,
  canEdit = false,
  today,
}: NonConformingTagFormProps) {
  const [state, formAction, isPending] = useActionState(action, {})
  // A Label picker write (add / rename / merge / undo) in flight: Submit waits, or the old label_id is submitted.
  const [labelBusy, setLabelBusy] = useState(false)
  const dv = defaultValues

  const tagDateIso = dv.tag_date ?? today
  const tagDateDisplay = formatDateLong(tagDateIso)

  const readonlyClass = 'cursor-not-allowed bg-muted text-muted-foreground'

  return (
    <div className="max-w-2xl">
      {!canEdit && (
        <div className="mb-4 rounded-lg border bg-muted px-4 py-2 text-sm text-muted-foreground">
          Read-only — your classification can&rsquo;t edit Human Resources.
        </div>
      )}

      <Panel as="div" className="p-6">
      <form action={formAction} className="flex flex-col gap-4">
        {/* Every field is a native input/select/textarea with no createPortal,
            so the disabled fieldset reaches all of them; `contents` keeps the
            flex gap on the form reaching the fields. */}
        <fieldset disabled={!canEdit} className="contents">
        <input type="hidden" name="employee_id" value={guard.id} />

        <div className="space-y-1">
          <Label htmlFor="nct-guard-code">Guard code</Label>
          {/* tap-ok: always-disabled read-only display field, never interactive */}
          <Input id="nct-guard-code" type="text" disabled value={guard.guard_code ?? ''} className={readonlyClass} />
        </div>

        <div className="space-y-1">
          <Label htmlFor="nct-guard">Guard</Label>
          {/* tap-ok: always-disabled read-only display field, never interactive */}
          <Input id="nct-guard" type="text" disabled value={guard.full_name ?? ''} className={readonlyClass} />
        </div>

        <div className="space-y-1">
          {/* A sibling label + the picker's id, never a wrapping <label>: the popover is not portaled, so a wrapping
              label would re-click the trigger and close it (R-LABEL). */}
          <Label htmlFor="nct-label-id">
            Label of Tag <span className="text-danger-fg">*</span>
          </Label>
          <NctLabelCombobox
            id="nct-label-id"
            name="label_id"
            required
            ariaLabel="Label of Tag"
            placeholder="— Select a label —"
            defaultValue={dv.label_id ?? ''}
            fallbackLabel={currentLabelText}
            options={labels}
            degraded={labelsDegraded}
            canAdd={canEditLabels}
            canManage={canEditLabels}
            boundRecord={tagId ? { table: 'non_conforming_tags', id: tagId } : undefined}
            onBusyChange={setLabelBusy}
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="nct-target-date">Target date</Label>
          <Input
            id="nct-target-date"
            type="date"
            name="target_date"
            defaultValue={dv.target_date ?? ''}
            className={TAP_MD}
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="nct-action-taken">Action taken</Label>
          <Textarea
            id="nct-action-taken"
            name="action_taken"
            rows={6}
            defaultValue={dv.action_taken ?? ''}
            className={cn(TAP_MD, 'min-h-32')}
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="nct-person-responsible">Person responsible</Label>
          <Input
            id="nct-person-responsible"
            type="text"
            name="person_responsible"
            defaultValue={dv.person_responsible ?? ''}
            className={TAP_MD}
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="nct-remarks">Remarks</Label>
          <Textarea
            id="nct-remarks"
            name="remarks"
            rows={5}
            defaultValue={dv.remarks ?? ''}
            className={cn(TAP_MD, 'min-h-28')}
          />
        </div>

        <div className="flex items-start gap-2 pt-1">
          {/* tap-ok: native checkbox — the sibling <label> below carries TAP_MD and forwards the tap via htmlFor */}
          <input
            type="checkbox"
            id="blocks_assignment_orders"
            name="blocks_assignment_orders"
            defaultChecked={dv.blocks_assignment_orders ?? false}
            className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
          />
          <label htmlFor="blocks_assignment_orders" className={cn(TAP_MD, 'inline-flex items-center text-sm')}>
            Stop assignment orders while open
          </label>
        </div>

        <div className="space-y-1">
          <Label htmlFor="nct-added-on">Added on</Label>
          {/* tap-ok: always-disabled read-only display field, never interactive */}
          <Input id="nct-added-on" type="text" disabled value={tagDateDisplay} className={readonlyClass} />
        </div>

        <div className="space-y-1">
          <Label htmlFor="nct-added-by">Added by</Label>
          {/* tap-ok: always-disabled read-only display field, never interactive */}
          <Input id="nct-added-by" type="text" disabled value={taggedByLabel} className={readonlyClass} />
        </div>

        {state?.error && (
          <p className="text-sm text-danger-fg">{state.error}</p>
        )}

        {canEdit && (
          <Button type="submit" disabled={isPending || labelBusy} className={cn(TAP_MD, 'w-full')}>
            {isPending ? (isEdit ? 'Updating…' : 'Submitting…') : (isEdit ? 'Update' : 'Submit')}
          </Button>
        )}
        </fieldset>
      </form>
      </Panel>
    </div>
  )
}
