'use client'

import { useCallback, useEffect, useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { Textarea } from '@/components/ui/textarea'
import {
  REQUIREMENT_UNITS, changedRequirementUnits, requirementText,
  type RequirementColumn, type RequirementUnitId,
} from '@/lib/client-requirements/fields'
import { readRequirementValues, toRequirementInputs, type RequirementInputs } from '@/lib/client-requirements/parse'
import { toRequirementValues } from '@/lib/client-requirements/resolve'
import { isUsable, sameValue, unitEffect, type UnitValue } from '@/lib/client-requirements/suggest'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { saveClientRequirements } from './actions'
import { loadRequirementEditor, type RequirementEditorData } from './load-actions'

const LOAD_FAILED = "Couldn't load the client's requirements"
const ACTION = cn(TAP_MD, 'h-auto whitespace-normal py-1 text-left')
const SELECT = cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm')
const FLAGS: RequirementUnitId[] = ['ojt_allowance', 'lady_guard', 'iot_required', 'ppe_exposed']
const DETACHMENTS = '/dashboard/admin/clients/detachments'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const readInputs = (inputs: RequirementInputs) => readRequirementValues((c) => inputs[c])
const inputsOf = (value: UnitValue) => toRequirementInputs(toRequirementValues(value))

function valueText(unit: RequirementUnitId, value: UnitValue): string {
  if (unit === 'ojt_days') return plural(value.ojt_days!, 'day')
  if (unit === 'min_years_experience') return plural(value.min_years_experience!, 'year')
  return requirementText(unit, toRequirementValues(value)) ?? ''
}

type Props = {
  clientId: string
  clientName: string
  uniform: { options: ManagedOption[]; perms: OptionListPerms; degraded: boolean } | null
  onClose: () => void
}

type Loaded = RequirementEditorData & { opened: RequirementInputs; draft: RequirementInputs }

export default function RequirementsEditor({ clientId, clientName, uniform, onClose }: Props) {
  const safeRefresh = useSafeRefresh()
  const [data, setData] = useState<Loaded | null>(null)
  // `factsOnly`: which read failed, so Retry repeats that one.
  const [loadError, setLoadError] = useState<{ text: string; factsOnly: boolean } | null>(null)
  const [saveError, setSaveError] = useState<{ text: string; conflict?: boolean } | null>(null)
  const [follow, setFollow] = useState(true)
  const [askDiscard, setAskDiscard] = useState(false)
  const [showKeep, setShowKeep] = useState<RequirementUnitId | null>(null)
  const [uniformBusy, setUniformBusy] = useState(false)
  const [isSaving, startSave] = useTransition()

  const fetchEditor = useCallback(async (factsOnly = false): Promise<RequirementEditorData | null> => {
    try {
      const res = await loadRequirementEditor(clientId)
      if ('ok' in res) return res
      setLoadError({ text: res.error, factsOnly })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'clients:requirement-editor')
      setLoadError({ text: actionFailureText(e, LOAD_FAILED), factsOnly })
    }
    return null
  }, [clientId])

  const load = useCallback(async () => {
    const res = await fetchEditor()
    if (!res) return
    const opened = toRequirementInputs(res.values ?? toRequirementValues({}))
    setData({ ...res, opened, draft: opened })
    setSaveError(null)
    setLoadError(null)
  }, [fetchEditor])

  useEffect(() => {
    void whenStreamSettled().then(load)
  }, [load])

  // Only the facts, for a form already open: adopting a newer version or values would let the next save overwrite another editor's change,
  // and would drop what is typed.
  const refreshFacts = async () => {
    const fresh = await fetchEditor(true)
    if (fresh) setData((d) => (d ? { ...d, facts: fresh.facts } : d))
  }

  const draft = data ? readInputs(data.draft) : null
  const changed = data && draft ? changedRequirementUnits(readInputs(data.opened), draft) : []
  const sameSites = new Set(data && draft ? REQUIREMENT_UNITS.flatMap((u) => unitEffect(u.id, data.facts[u.id], draft, follow).same.map((s) => s.id)) : [])
  const suggestions = data && draft
    ? REQUIREMENT_UNITS.filter((u) => data.facts[u.id].suggestion && draft[u.columns[0]] === null)
    : []
  const willFollow = follow && sameSites.size > 0

  const edit = (patch: Partial<RequirementInputs>) => setData((d) => (d ? { ...d, draft: { ...d.draft, ...patch } } : d))
  const use = (unit: RequirementUnitId, value: UnitValue) => {
    const inputs = inputsOf(value)
    edit(Object.fromEntries(REQUIREMENT_UNITS.find((u) => u.id === unit)!.columns.map((c) => [c, inputs[c]])))
  }
  const useAll = () => suggestions.forEach((u) => use(u.id, data!.facts[u.id].suggestion!))

  function requestClose() {
    if (isSaving) return
    if (changed.length) setAskDiscard(true)
    else onClose()
  }

  function save() {
    if (!data) return
    const sent = data.draft
    setSaveError(null)
    startSave(async () => {
      try {
        const res = await saveClientRequirements({ clientId, expectedVersion: data.version, values: sent, follow: willFollow })
        // An ok or a conflict revalidated the page itself; any other answer still owes a refresh a rejected save armed.
        if (noteServerReached() && !('ok' in res) && !('conflict' in res)) await safeRefresh()
        if (!('ok' in res)) {
          const text = 'message' in res ? String(res.message) : res.error
          setSaveError({ text, conflict: 'conflict' in res })
          return
        }
        toast.success(willFollow ? `Saved. ${plural(res.followed, 'detachment')} switched to follow ${clientName}.` : 'Saved.')
        setData((d) => (d ? { ...d, version: res.version, opened: sent } : d))
        await refreshFacts()
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'clients:requirement-save')
        setSaveError({ text: actionFailureText(e, maybeDoneText('Save', 'saved')) })
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  function control(unit: RequirementUnitId, column: RequirementColumn, value: string) {
    const props = { id: `client-${column}`, value, onChange: (e: { target: { value: string } }) => edit({ [column]: e.target.value }) }
    if (FLAGS.includes(unit)) {
      return (
        <select {...props} className={SELECT}>
          <option value="">Not set</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      )
    }
    if (unit === 'uniform_type') {
      return (
        <OptionListCombobox
          listKey="uniform_type" id={props.id} name={column} ariaLabel="Uniform Type" placeholder="Not set" value={value}
          options={uniform?.options ?? []} canAdd={uniform?.perms.canAdd ?? false} canManage={false}
          degraded={uniform?.degraded ?? true} onBusyChange={setUniformBusy} onChange={(v) => edit({ uniform_type: v })}
        />
      )
    }
    if (unit === 'additional_req') return <Textarea {...props} className={TAP_MD} rows={3} />
    // Text, not type="number": a half-typed number ("1e") reads as blank there, and a blank save clears the stored value. As text it
    // reaches the save's number check.
    const inputMode = unit === 'ojt_days' ? 'numeric' : unit === 'min_years_experience' ? 'decimal' : undefined
    return <Input {...props} className={TAP_MD} type="text" inputMode={inputMode} />
  }

  function evidence(unit: RequirementUnitId, label: string, groups: { value: UnitValue; count: number }[]) {
    if (!groups.length) return null
    const suggestion = data!.facts[unit].suggestion
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">{label}:</span>
        {groups.map((g) => {
          const text = `${valueText(unit, g.value)} (${g.count})`
          if (!isUsable(unit, g.value)) return <span key={text} className="break-words">{text}</span>
          return (
            <span key={text} className="inline-flex flex-wrap items-center gap-1">
              <Button type="button" variant="outline" size="sm" className={ACTION} aria-label={`Use ${text} from ${label.toLowerCase()}`}
                onClick={() => use(unit, g.value)}>
                {text}
              </Button>
              {suggestion && sameValue(unit, suggestion, g.value) && <StatusChip tone="info">Suggested</StatusChip>}
            </span>
          )
        })}
      </div>
    )
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) requestClose() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        // The dialog hears Escape before the uniform picker does: with its list open, Escape closes only the list.
        onEscapeKeyDown={(e) => { if (document.querySelector('[role="dialog"] [role="listbox"]')) e.preventDefault() }}>
        <DialogHeader>
          <DialogTitle className="break-words pr-10 leading-snug">{clientName}: client requirements</DialogTitle>
          <DialogDescription>Its detachments follow these unless they have their own value.</DialogDescription>
        </DialogHeader>
        {loadError && <LoadFailedAlert what="the client's requirements" error={loadError.text} onRetry={() => { setLoadError(null); void (loadError.factsOnly ? refreshFacts() : load()) }} />}
        {!data && !loadError && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
        {data && draft && (
          <div className="min-w-0 space-y-4">
            {suggestions.length > 0 && (
              <Button type="button" variant="outline" className={ACTION} onClick={useAll}>
                Use all {plural(suggestions.length, 'suggestion')}
              </Button>
            )}
            {REQUIREMENT_UNITS.map(({ id, label, columns }) => {
              const facts = data.facts[id]
              const appGroups = facts.own.map((g) => ({ value: g.value, count: g.detachments.length }))
              const none = facts.sheet.flatMap((g) => g.none)
              const effect = changed.includes(id) ? unitEffect(id, facts, draft, follow) : null
              return (
                <div key={id} role="group" aria-label={label} className="min-w-0 space-y-2 border-t pt-3">
                  <label htmlFor={`client-${columns[0]}`} className="block text-sm font-medium text-foreground">{label}</label>
                  {control(id, columns[0], data.draft[columns[0]])}
                  {id === 'lady_guard' && data.draft.lady_guard_required === 'true' && (
                    <div>
                      <label htmlFor="client-lg_height_req" className="mb-1 block text-sm font-medium text-foreground">Height (LG)</label>
                      <Input id="client-lg_height_req" value={data.draft.lg_height_req} className={TAP_MD}
                        onChange={(e) => edit({ lg_height_req: e.target.value })} />
                    </div>
                  )}
                  {evidence(id, 'In the app', appGroups)}
                  {evidence(id, 'In the sheet', facts.sheet)}
                  {none.length > 0 && <p className="break-words text-xs text-muted-foreground">N/A in the sheet: {none.map((s) => s.name).join(', ')}</p>}
                  {effect && (
                    <div className="rounded-md bg-info-bg px-3 py-2 text-sm text-info-fg">
                      <div className="flex flex-wrap items-center gap-2">
                        <span>{draft[columns[0]] === null ? 'Not set for' : 'Applies to'} {plural(effect.applies, 'detachment')},</span>
                        {effect.keep.length === 0 ? <span>none keep their own.</span> : (
                          <Button type="button" variant="outline" size="sm" className={ACTION} aria-expanded={showKeep === id}
                            onClick={() => setShowKeep(showKeep === id ? null : id)}>
                            {effect.keep.length === 1 ? '1 keeps its own' : `${effect.keep.length} keep their own`}
                          </Button>
                        )}
                      </div>
                      {showKeep === id && (
                        <ul className="mt-1">
                          {effect.keep.map((s) => (
                            <li key={s.id}>
                              <Link href={`${DETACHMENTS}/${s.id}?tab=requirements`} target="_blank" rel="noopener noreferrer"
                                className={cn(TAP_MD, 'inline-flex items-center break-words underline')}>{s.name}</Link>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
            {sameSites.size > 0 && (
              <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm')}>
                {/* tap-ok: the wrapping label is the 44px target */}
                <input type="checkbox" className="mt-0.5 size-4" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
                <span>
                  {sameSites.size === 1 ? 'Let the 1 detachment that already has the same value' : `Let the ${sameSites.size} detachments that already have the same value`} follow this client. Nothing changes for them today.
                </span>
              </label>
            )}
            {saveError && (
              <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-danger-bg px-3 py-2 text-sm text-danger-fg">
                <span className="break-words">{saveError.text}</span>
                {saveError.conflict && <Button type="button" variant="outline" size="sm" className={ACTION} onClick={() => void load()}>Reload</Button>}
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} disabled={isSaving} onClick={requestClose}>Cancel</Button>
          <Button type="button" className={TAP_MD} disabled={isSaving || uniformBusy || !data || (!changed.length && !willFollow)} onClick={save}>
            {isSaving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
        <ConfirmActionDialog
          open={askDiscard}
          onOpenChange={setAskDiscard}
          title="Discard your changes?"
          description="What you changed here has not been saved."
          confirmLabel="Discard"
          confirmVariant="destructive"
          cancelLabel="Keep editing"
          onConfirm={() => { setAskDiscard(false); onClose() }}
        />
      </DialogContent>
    </Dialog>
  )
}
