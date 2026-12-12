'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Info, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import AccessibilityFormView, { CIVIL_STATUS_OPTIONS, type Employee } from '@/app/(auth)/accessibility/new/AccessibilityFormView'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import type { ManagedOption } from '@/lib/option-lists/types'
import {
  DEFAULT_FORM_SETTINGS, FIELD_STATUSES, FORM_FIELD_KEYS, FORM_TEXT_LIMITS, LOCKED_FIELDS, sameFormSettings,
  type AccessibilityFormSettings, type FieldStatus, type FormFieldKey,
} from '@/lib/accessibility/form-settings'
import { actionFailureText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { saveAccessibilityFormSettings } from './form-settings-actions'
import { useUnsavedChangesGuard } from '@/app/dashboard/admin/clients/detachments/[id]/idofs/useUnsavedChangesGuard'

const SAMPLE: Employee = {
  id: 'preview', full_name: 'Juan Dela Cruz', guard_code: 'SAMPLE', contact_number: null, civil_status: null, street: null, barangay: null,
  city: null, mode_of_transportation: null, travel_time_to_detachment: null, travel_time_home: null,
  children_visit_frequency: null, spouse_visit_frequency: null,
}
const STATUS_LABEL: Record<FieldStatus, string> = { required: 'Required', optional: 'Optional', hidden: 'Hidden' }

function Counter({ value, cap }: { value: string; cap: number }) {
  return <span className={`text-xs tabular-nums ${value.trim().length > cap ? 'text-danger-fg' : 'text-muted-foreground'}`}>{value.length}/{cap}</span>
}

type FormTabProps = {
  initial: AccessibilityFormSettings
  /** 0 = nothing saved yet. Sent back as the expected revision on Save. */
  initialRevision: number
  updatedAt: string | null
  updatedBy: string | null
  available: boolean
  /** The saved form could not be READ (not the same as "not set up yet"): no editor, an alert with Retry. */
  loadFailed: boolean
  canSave: boolean
  cityOptions: ManagedOption[]
  cityDegraded: boolean
}

/** Keyed so a successful Retry after a failed FIRST read (a refresh that keeps client state) mounts the editor afresh with the recovered settings and revision, not the built-in ones the failed read seeded. Once a read has succeeded the key stays put, so a later failed refresh keeps the admin's unsaved draft and revision. */
export default function FormTabClient(props: FormTabProps) {
  // State derived from props during render (not a ref written in render, which is unsafe if React abandons the render).
  const [everLoaded, setEverLoaded] = useState(!props.loadFailed)
  if (!props.loadFailed && !everLoaded) setEverLoaded(true)
  return <FormTabBody key={props.loadFailed && !everLoaded ? 'failed' : 'loaded'} {...props} />
}

function FormTabBody({
  initial, initialRevision, updatedAt, updatedBy, available, loadFailed, canSave, cityOptions, cityDegraded,
}: FormTabProps) {
  const [saved, setSaved] = useState(initial)
  const [draft, setDraft] = useState(initial)
  const [revision, setRevision] = useState(initialRevision)
  const [meta, setMeta] = useState<{ at: string | null; by: string | null }>({ at: updatedAt, by: updatedBy })
  const [seen, setSeen] = useState({ initial, initialRevision, updatedAt, updatedBy })
  // A refresh that brings newer server values: a CLEAN form adopts them (else Save would send a stale revision). A dirty draft keeps its
  // own values and the newer snapshot stays pending (`seen` is not advanced), so it is adopted as soon as the draft is clean again (after
  // Discard, or edited back to the saved values); the server's expected-revision check stays the conflict guard. A snapshot OLDER than the
  // form's own revision (a pending one overtaken by this form's Save, or a refresh that started before it) is marked seen but never applied,
  // so the revision only moves forward. A failed read carries built-in values and is ignored.
  if (
    !loadFailed && sameFormSettings(draft, saved) &&
    (seen.initialRevision !== initialRevision || seen.updatedAt !== updatedAt || seen.updatedBy !== updatedBy || !sameFormSettings(seen.initial, initial))
  ) {
    setSeen({ initial, initialRevision, updatedAt, updatedBy })
    if (initialRevision >= revision) {
      setSaved(initial)
      setDraft(initial)
      setRevision(initialRevision)
      setMeta({ at: updatedAt, by: updatedBy })
    }
  }
  const [saving, setSaving] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [resetAllOpen, setResetAllOpen] = useState(false)
  const [previewCivil, setPreviewCivil] = useState('')
  const [showPreview, setShowPreview] = useState(false)

  const dirty = useMemo(() => !sameFormSettings(draft, saved), [draft, saved])

  // Warns before a reload, an in-app tab link or browser Back throws the unsaved edits away (the same hook the IDOF entry form uses).
  const router = useRouter()
  const leaveGuard = useUnsavedChangesGuard({
    dirty,
    navigate: (href) => router.push(href),
    replace: (href) => router.replace(href),
    fallbackHref: '/dashboard/admin/deployment/accessibility',
  })

  const setTop = (k: 'title' | 'intro' | 'submitLabel', v: string) => setDraft((d) => ({ ...d, [k]: v }))
  const setField = (k: FormFieldKey, patch: Partial<AccessibilityFormSettings['fields'][FormFieldKey]>) =>
    setDraft((d) => ({ ...d, fields: { ...d.fields, [k]: { ...d.fields[k], ...patch } } }))

  async function save() {
    setSaving(true)
    setErrorText(null)
    try {
      const r = await saveAccessibilityFormSettings(draft, revision)
      if ('ok' in r) {
        setSaved(draft)
        setRevision(r.revision)
        setMeta({ at: r.updatedAt, by: 'you' })
        toast.success('Form saved. Guards see it now.')
      } else {
        setErrorText(r.error)
      }
    } catch (e) {
      setErrorText(actionFailureText(e, "Couldn't save the form. Please try again."))
    } finally {
      setSaving(false)
    }
  }

  const preview = (
    <div className="space-y-2">
      <label className="flex flex-wrap items-center gap-2 text-sm text-foreground">
        Preview as
        <select value={previewCivil} onChange={(e) => setPreviewCivil(e.target.value)} className="h-11 rounded-md border border-input bg-background px-2 py-1.5 md:h-auto">
          <option value="">Civil status not chosen</option>
          {CIVIL_STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      <AccessibilityFormView
        key={previewCivil}
        preview
        employee={{ ...SAMPLE, civil_status: previewCivil || null }}
        settings={draft}
        cityOptions={cityOptions}
        cityDegraded={cityDegraded}
      />
    </div>
  )

  const status = meta.at
    ? <span>Last changed by {meta.by ?? 'an admin'} on <PhtDateTime value={meta.at} preset="medium" /></span>
    : <span>Using the built-in form</span>

  const leaveDialog = (
    <ConfirmActionDialog
      open={leaveGuard.promptOpen}
      onOpenChange={leaveGuard.onPromptOpenChange}
      title="Discard your changes?"
      description="The form changes you made have not been saved."
      confirmLabel="Discard"
      onConfirm={leaveGuard.discard}
    />
  )

  const failedAlert = (
    <div className="space-y-2">
      <LoadFailedAlert what="the saved form" />
      <p className="text-sm text-muted-foreground">Guards still see the built-in form.</p>
    </div>
  )

  if (!canSave) {
    return (
      <div className="space-y-3">
        <Alert className="flex flex-wrap items-center gap-3 border-info-fg/30 bg-info-bg text-info-fg">
          <Info aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-info-fg">
            You can view the form; only Deployment editors can change it.
          </AlertDescription>
        </Alert>
        {loadFailed ? failedAlert : <p className="text-sm text-muted-foreground">This is the form guards see. {status}</p>}
        {!loadFailed && preview}
      </div>
    )
  }

  // No editor over a form that could not be read: it would show the built-in wording as if it were the saved one. A dirty draft kept
  // through a failed refresh keeps its leave guard armed, so its prompt must still render here.
  if (loadFailed) return <>{failedAlert}{leaveDialog}</>

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <p>{status}</p>
        <Button type="button" variant="outline" onClick={() => setResetAllOpen(true)} className={TAP_MD}>
          Reset all to default
        </Button>
      </div>
      {!available && (
        <Alert role="status" className="flex items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
            Form settings are not set up yet: guards see the built-in form.
          </AlertDescription>
        </Alert>
      )}

      <Button type="button" variant="outline" onClick={() => setShowPreview((v) => !v)} className={cn('lg:hidden', TAP_MD)}>
        {showPreview ? 'Hide preview' : 'Show preview'}
      </Button>
      {showPreview && <div className="lg:hidden">{preview}</div>}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="space-y-4">
          <Panel title="Form">
            <div className="space-y-3">
            {([['title', 'Title', FORM_TEXT_LIMITS.title], ['intro', 'Intro text', FORM_TEXT_LIMITS.intro], ['submitLabel', 'Button text', FORM_TEXT_LIMITS.submitLabel]] as const).map(([k, label, cap]) => (
              <div key={k}>
                <div className="flex justify-between"><Label htmlFor={`form-${k}`}>{label}</Label><Counter value={draft[k]} cap={cap} /></div>
                <Input id={`form-${k}`} value={draft[k]} onChange={(e) => setTop(k, e.target.value)} className={TAP_MD} />
              </div>
            ))}
            </div>
          </Panel>

          {FORM_FIELD_KEYS.map((k) => {
            const f = draft.fields[k]
            const locked = LOCKED_FIELDS.has(k)
            return (
              <Panel
                key={k}
                title={DEFAULT_FORM_SETTINGS.fields[k].label}
                titleAs="h2"
                actions={<Button type="button" variant="ghost" onClick={() => setField(k, DEFAULT_FORM_SETTINGS.fields[k])} className={cn(TAP_MD, 'text-link')}>Reset to default</Button>}
              >
                <div className="space-y-3">
                <div>
                  <div className="flex justify-between"><Label htmlFor={`label-${k}`}>Label</Label><Counter value={f.label} cap={FORM_TEXT_LIMITS.label} /></div>
                  <Input id={`label-${k}`} value={f.label} onChange={(e) => setField(k, { label: e.target.value })} className={TAP_MD} />
                </div>
                <div>
                  <div className="flex justify-between"><Label htmlFor={`help-${k}`}>Help text</Label><Counter value={f.help} cap={FORM_TEXT_LIMITS.help} /></div>
                  <Input id={`help-${k}`} value={f.help} onChange={(e) => setField(k, { help: e.target.value })} className={TAP_MD} />
                </div>
                <div role="group" aria-label={`${DEFAULT_FORM_SETTINGS.fields[k].label} status`} className="flex gap-2">
                  {FIELD_STATUSES.map((s) => (
                    <Button
                      key={s} type="button" variant={f.status === s ? 'default' : 'outline'} aria-pressed={f.status === s} disabled={locked && s !== 'required'}
                      onClick={() => setField(k, { status: s })}
                      className={cn(TAP_MD, 'flex-1')}
                    >
                      {STATUS_LABEL[s]}
                    </Button>
                  ))}
                </div>
                {locked && <p className="text-xs text-muted-foreground">Always asked: the roster import relies on the guard confirming it.</p>}
                </div>
              </Panel>
            )
          })}
        </div>
        <div className="hidden lg:block"><div className="sticky top-4">{preview}</div></div>
      </div>

      {errorText && (
        <Alert variant="destructive" className="flex items-center gap-3">
          <AlertDescription className="min-w-0 flex-1 break-words font-medium text-danger-fg">{errorText}</AlertDescription>
        </Alert>
      )}

      {dirty && (
        <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t bg-background/95 py-3">
          <span className="mr-auto text-sm text-muted-foreground">Unsaved changes</span>
          <Button type="button" variant="outline" onClick={() => { setDraft(saved); setErrorText(null) }} disabled={saving} className={TAP_MD}>Discard</Button>
          <Button type="button" onClick={save} disabled={saving || !available} className={TAP_MD}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}

      {leaveDialog}
      <ConfirmActionDialog
        open={resetAllOpen}
        onOpenChange={setResetAllOpen}
        title="Reset the whole form to default?"
        description="Every wording and Required / Optional / Hidden choice goes back to the built-in form in the editor. Nothing changes for guards until you Save."
        confirmLabel="Reset all"
        onConfirm={() => { setDraft(DEFAULT_FORM_SETTINGS); setResetAllOpen(false) }}
      />
    </div>
  )
}
