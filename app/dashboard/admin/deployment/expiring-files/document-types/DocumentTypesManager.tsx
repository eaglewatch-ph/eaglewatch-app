'use client'

import { useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  upsertDocumentType,
  setDocumentTypeActive,
  type DocumentType,
} from '@/lib/employees/document-types'

const APPLIES_TO_LABELS: Record<DocumentType['applies_to'], string> = {
  all: 'All',
  supervisor: 'Supervisor',
  armed: 'Armed',
}

interface FormState {
  label: string
  key: string
  applies_to: DocumentType['applies_to']
  default_validity_months: string
  requires_expiry: boolean
  is_required: boolean
  sort_order: string
  reminder_days: [string, string, string]
}

function toForm(t: DocumentType): FormState {
  return {
    label: t.label,
    key: t.key,
    applies_to: t.applies_to,
    default_validity_months: t.default_validity_months == null ? '' : String(t.default_validity_months),
    requires_expiry: t.requires_expiry,
    is_required: t.is_required,
    sort_order: String(t.sort_order),
    reminder_days: [
      String(t.reminder_days[0] ?? 60),
      String(t.reminder_days[1] ?? 30),
      String(t.reminder_days[2] ?? 7),
    ],
  }
}

const NEW_FORM: FormState = {
  label: '',
  key: '',
  applies_to: 'all',
  default_validity_months: '',
  requires_expiry: true,
  is_required: false,
  sort_order: '0',
  reminder_days: ['60', '30', '7'],
}

export default function DocumentTypesManager({
  initialTypes,
  canEdit = true,
}: {
  initialTypes: DocumentType[]
  canEdit?: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [editing, setEditing] = useState<DocumentType | 'new' | null>(null)
  const [form, setForm] = useState<FormState>(NEW_FORM)
  const [error, setError] = useState<string | null>(null)
  const [sectionError, setSectionError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const [togglingId, setTogglingId] = useState<string | null>(null)

  const openNew = () => {
    setForm(NEW_FORM)
    setError(null)
    setEditing('new')
  }

  const openEdit = (t: DocumentType) => {
    setForm(toForm(t))
    setError(null)
    setEditing(t)
  }

  const closeDialog = () => {
    setEditing(null)
    setError(null)
  }

  const isEdit = editing !== null && editing !== 'new'

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    const validityRaw = form.default_validity_months.trim()
    const default_validity_months = validityRaw === '' ? null : Number(validityRaw)
    if (default_validity_months !== null && !Number.isFinite(default_validity_months)) {
      setError('Default validity must be a number (or left blank).')
      return
    }

    const sort_order = Number(form.sort_order)
    if (!Number.isFinite(sort_order)) {
      setError('Sort order must be a number.')
      return
    }

    const reminder_days = form.reminder_days.map((v) => Number(v.trim()))
    if (
      form.reminder_days.some((v) => v.trim() === '') ||
      reminder_days.some((n) => !Number.isInteger(n) || n <= 0)
    ) {
      setError('Each reminder tier must be a positive whole number of days.')
      return
    }

    if (!form.key.trim() || !form.label.trim()) {
      setError('Key and label are required.')
      return
    }

    startTransition(async () => {
      try {
        const result = await upsertDocumentType({
          id: isEdit ? (editing as DocumentType).id : undefined,
          key: form.key.trim().toLowerCase(),
          label: form.label.trim(),
          applies_to: form.applies_to,
          default_validity_months,
          requires_expiry: form.requires_expiry,
          is_required: form.is_required,
          sort_order,
          reminder_days,
        })
        // The server answered; upsertDocumentType revalidates nothing, so the refresh below is the one repaint (and covers any refresh owed),
        // and a returned error refreshes only when an earlier rejected attempt left one owed.
        const owed = noteServerReached()
        if (!result.ok) {
          setError(result.error)
          if (owed) await safeRefresh()
          return
        }
        closeDialog()
        await safeRefresh()
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary. A redirect is navigating away; any other rejection may have saved the type
        // with only the response lost: fixed text in the open dialog (it keeps what was typed), one breadcrumb, one probed refresh (none when signed out).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'document-types:save')
        setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  const toggleActive = (t: DocumentType, next: boolean) => {
    setSectionError(null)
    setTogglingId(t.id)
    startTransition(async () => {
      try {
        const result = await setDocumentTypeActive(t.id, next)
        setTogglingId(null)
        const owed = noteServerReached() // as in handleSubmit: ok is repainted below, a returned error refreshes only when one is owed
        if (!result.ok) {
          setSectionError(result.error)
          if (owed) await safeRefresh()
          return
        }
        await safeRefresh()
      } catch (e) {
        setTogglingId(null)
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'document-types:toggle-active')
        setSectionError(actionFailureText(e, maybeDoneText(next ? 'Re-activate' : 'Retire', next ? 're-activated' : 'retired')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  return (
    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <header className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-gray-800">{initialTypes.length} document type{initialTypes.length === 1 ? '' : 's'}</h2>
        <Button size="sm" className={TAP_MD} onClick={openNew} disabled={!canEdit}>Add type</Button>
      </header>

      {!canEdit && (
        <div className="mx-4 mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Read-only — your classification can view document types but not edit them.
        </div>
      )}

      {sectionError && (
        <div role="alert" className="mx-4 mt-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">
          {sectionError}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr>
              <th className="text-left px-3 py-2">Label</th>
              <th className="text-left px-3 py-2">Key</th>
              <th className="text-center px-3 py-2">Required</th>
              <th className="text-left px-3 py-2">Applies to</th>
              <th className="text-right px-3 py-2">Validity (mo)</th>
              <th className="text-left px-3 py-2">Reminder tiers</th>
              <th className="text-center px-3 py-2">Active</th>
              <th className="w-16 px-3 py-2"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {initialTypes.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-6 text-center text-gray-400">No document types yet.</td>
              </tr>
            )}
            {initialTypes.map((t) => (
              <tr key={t.id} className={t.is_active ? '' : 'opacity-60'}>
                <td className="px-3 py-2 font-medium text-gray-800">{t.label}</td>
                <td className="px-3 py-2 font-mono text-xs text-gray-500">{t.key}</td>
                <td className="px-3 py-2 text-center">{t.is_required ? 'Yes' : '—'}</td>
                <td className="px-3 py-2">{APPLIES_TO_LABELS[t.applies_to]}</td>
                <td className="px-3 py-2 text-right tabular-nums">{t.default_validity_months ?? '—'}</td>
                <td className="px-3 py-2 text-gray-600">{t.reminder_days.join(' · ')}</td>
                <td className="px-3 py-2 text-center">
                  {/* A 44px box around the 32x18 switch, not a hit slop: the
                      slop would overhang this row's neighbours in a dense
                      table (tap-target.ts trap 2). The label forwards the tap
                      to the Switch; the aria-label below stays its name. */}
                  <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                    {/* tap-ok: the 44px box is the wrapping <label>, not the 32x18 control */}
                    <Switch
                      checked={t.is_active}
                      disabled={!canEdit || (isPending && togglingId === t.id)}
                      onCheckedChange={(next) => toggleActive(t, next)}
                      aria-label={`${t.is_active ? 'Retire' : 'Activate'} ${t.label}`}
                    />
                  </label>
                </td>
                <td className="px-3 py-2 text-right">
                  <Button size="sm" variant="outline" className={TAP_MD} onClick={() => openEdit(t)} disabled={!canEdit}>Edit</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Dialog open={editing !== null} onOpenChange={(open) => { if (!open) closeDialog() }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{isEdit ? 'Edit document type' : 'Add document type'}</DialogTitle>
            <DialogDescription>
              Configure validity, requirement, and the 3 reminder tiers (days before expiry).
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="dt-label">Label</Label>
              <Input
                id="dt-label"
                className={TAP_MD}
                value={form.label}
                onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
                placeholder="e.g. PNP License"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="dt-key">Key</Label>
              <Input
                id="dt-key"
                value={form.key}
                disabled={isEdit}
                onChange={(e) => setForm((f) => ({ ...f, key: e.target.value.toLowerCase() }))}
                placeholder="e.g. pnp_license"
                className={cn('font-mono', TAP_MD)}
              />
              <p className="text-xs text-gray-500">Lowercase slug. Cannot be changed after creation.</p>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="dt-applies">Applies to</Label>
                <select
                  id="dt-applies"
                  value={form.applies_to}
                  onChange={(e) => setForm((f) => ({ ...f, applies_to: e.target.value as DocumentType['applies_to'] }))}
                  className={cn('w-full rounded-md border border-input bg-transparent px-3 text-base md:text-sm shadow-xs', TAP_SELECT_MD)}
                >
                  <option value="all">All</option>
                  <option value="supervisor">Supervisor</option>
                  <option value="armed">Armed</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="dt-validity">Default validity (months)</Label>
                <Input
                  id="dt-validity"
                  type="number"
                  className={TAP_MD}
                  value={form.default_validity_months}
                  onChange={(e) => setForm((f) => ({ ...f, default_validity_months: e.target.value }))}
                  placeholder="blank = no expiry"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>Reminder tiers (days before expiry)</Label>
              <div className="grid grid-cols-3 gap-2">
                {([0, 1, 2] as const).map((i) => (
                  <Input
                    key={i}
                    type="number"
                    step={1}
                    className={TAP_MD}
                    value={form.reminder_days[i]}
                    aria-label={`Reminder tier ${i + 1} (days before expiry)`}
                    onChange={(e) =>
                      setForm((f) => {
                        const next: [string, string, string] = [...f.reminder_days]
                        next[i] = e.target.value
                        return { ...f, reminder_days: next }
                      })
                    }
                  />
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="dt-sort">Sort order</Label>
                <Input
                  id="dt-sort"
                  type="number"
                  step={1}
                  className={TAP_MD}
                  value={form.sort_order}
                  onChange={(e) => setForm((f) => ({ ...f, sort_order: e.target.value }))}
                />
              </div>
              <div className="flex flex-col justify-end gap-2 pb-1">
                <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
                  <Checkbox
                    className={TAP_SLOP_FIXED_MD}
                    checked={form.requires_expiry}
                    onCheckedChange={(c) => setForm((f) => ({ ...f, requires_expiry: c === true }))}
                  />
                  Requires expiry date
                </label>
                <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
                  <Checkbox
                    className={TAP_SLOP_FIXED_MD}
                    checked={form.is_required}
                    onCheckedChange={(c) => setForm((f) => ({ ...f, is_required: c === true }))}
                  />
                  Required document
                </label>
              </div>
            </div>

            {error && (
              <div role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">
                {error}
              </div>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" className={TAP_MD} onClick={closeDialog} disabled={isPending}>
                Cancel
              </Button>
              <Button type="submit" className={TAP_MD} disabled={isPending}>
                {isPending ? 'Saving…' : isEdit ? 'Save changes' : 'Add type'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  )
}
