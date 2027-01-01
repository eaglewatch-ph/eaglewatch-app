'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatusChip } from '@/components/ui/status-chip'
import { Textarea } from '@/components/ui/textarea'
import { loadRequirementDefaults } from '@/app/dashboard/admin/clients/companies/requirements/load-actions'
import {
  REQUIREMENT_UNITS, changedRequirementUnits, requirementText,
  type RequirementColumn, type RequirementUnitId, type RequirementValues,
} from '@/lib/client-requirements/fields'
import { readRequirementValues, toRequirementInputs, type RequirementInputs } from '@/lib/client-requirements/parse'
import { actionFailureText } from '@/lib/ui/failure-text'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'
import { cn } from '@/lib/utils'

const LOAD_FAILED = "Couldn't load the client's requirements"

export type RequirementDefaultsState = 'none' | 'loading' | 'ready' | 'failed'

/**
 * The chosen company's requirements: loaded when the company changes, re-read behind the shown values when the page is visible again
 * (a lost re-read changes nothing). A reply for another company, or older than the one shown, is never shown.
 */
export function useRequirementDefaults(clientId: string) {
  const [attempt, setAttempt] = useState(0)
  const key = `${clientId}:${attempt}`
  const [loaded, setLoaded] = useState<{ key: string; read: number; values: RequirementValues | null; error: string | null } | null>(null)
  const reads = useRef(0)
  useEffect(() => {
    if (!clientId) return
    let cancelled = false
    const load = (background: boolean) => {
      const read = ++reads.current
      const show = (values: RequirementValues | null, error: string | null) =>
        setLoaded((shown) => (shown && shown.read > read ? shown : { key, read, values, error }))
      whenStreamSettled()
        .then(() => (cancelled ? null : loadRequirementDefaults(clientId)))
        .then((res) => {
          if (cancelled || !res) return
          if ('ok' in res) show(res.values, null)
          else if (!background) show(null, res.error)
        })
        .catch((e: unknown) => {
          if (cancelled) return
          addBreadcrumbLazy('action.rejected', 'detachments:requirement-defaults')
          if (!background) show(null, actionFailureText(e, LOAD_FAILED))
        })
    }
    load(false)
    const stop = onPageVisibilityChange((visibility) => { if (visibility === 'visible') load(true) })
    return () => { cancelled = true; stop() }
  }, [clientId, key])
  const current = loaded?.key === key ? loaded : null
  const state: RequirementDefaultsState = !clientId ? 'none' : !current ? 'loading' : current.error ? 'failed' : 'ready'
  return { state, values: current?.values ?? null, error: current?.error ?? null, retry: () => setAttempt((a) => a + 1) }
}

const readInputs = (inputs: RequirementInputs) => readRequirementValues((c) => inputs[c])

/**
 * The requirement fields' draft and the values the form opened with. A save returns what is now stored: that becomes the new "opened with",
 * and a unit nobody edited (neither in the post nor since) shows it, so it stays unwritten. Anything typed is kept.
 */
export function useRequirementDraft(row: Record<string, unknown>, stored: RequirementValues | undefined) {
  const [state, setState] = useState(() => {
    const opened = readRequirementValues((c) => row[c])
    return { opened, own: toRequirementInputs(opened) }
  })
  const sent = useRef<RequirementValues | null>(null)
  useEffect(() => {
    if (!stored) return
    const submitted = sent.current
    setState(({ opened, own }) => {
      const now = readRequirementValues((c) => stored[c])
      const edited = new Set([
        ...changedRequirementUnits(opened, submitted ?? opened),
        ...changedRequirementUnits(opened, readInputs(own)),
      ])
      const fresh = toRequirementInputs(now)
      const next = { ...own }
      for (const unit of REQUIREMENT_UNITS) {
        if (!edited.has(unit.id)) for (const c of unit.columns) next[c] = fresh[c]
      }
      return { opened: now, own: next }
    })
  }, [stored])
  return {
    opened: state.opened,
    own: state.own,
    change: (column: RequirementColumn, value: string) => setState((s) => ({ ...s, own: { ...s.own, [column]: value } })),
    markSent: (fd: FormData) => { sent.current = readRequirementValues((c) => fd.get(c)) },
  }
}

const LABEL = 'mb-1 block text-sm font-medium text-foreground'
const NOTE = 'text-xs text-muted-foreground break-words'
const SELECT = cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm')
const ACTION = cn(TAP_MD, 'h-auto whitespace-normal py-1')

const HELP: Partial<Record<RequirementUnitId, string>> = {
  min_years_experience: 'Guards posted here below this total experience (EW + outside) are flagged in the Below-site-minimum anomaly and on the Placement / Guard Fit map.',
  education_req: 'Kept on the detachment record only — applicant screening uses the minimum education in the screening criteria below.',
}

type Props = {
  /** What the inputs hold; '' = same as client. */
  own: RequirementInputs
  onChange: (column: RequirementColumn, value: string) => void
  /** The chosen company's requirements (null: none recorded, or not loaded). */
  defaults: RequirementValues | null
  defaultsState: RequirementDefaultsState
  loadError: string | null
  onRetry: () => void
  clientId: string
  clientName: string
  companyChanged: boolean
  detachmentId?: string
  uniformOptions: ManagedOption[]
  uniformPerms: OptionListPerms
  uniformDegraded: boolean
  onUniformBusyChange: (busy: boolean) => void
  /** An edit the form's own change listener cannot see (a button, the uniform picker). */
  onDirty: () => void
}

export default function ClientRequirementsFields({
  own, onChange, defaults, defaultsState, loadError, onRetry, clientId, clientName, companyChanged,
  detachmentId, uniformOptions, uniformPerms, uniformDegraded, onUniformBusyChange, onDirty,
}: Props) {
  // Units whose input the editor opened or typed in: emptying one must not swap the input out from under them.
  const [open, setOpen] = useState<ReadonlySet<RequirementUnitId>>(new Set())
  const [focusOn, setFocusOn] = useState<RequirementUnitId | null>(null)
  const setUnitOpen = (id: RequirementUnitId, isOpen: boolean) => setOpen((prev) => {
    if (prev.has(id) === isOpen) return prev
    const next = new Set(prev)
    if (isOpen) next.add(id)
    else next.delete(id)
    return next
  })
  const clientText = (id: RequirementUnitId) => (defaults ? requirementText(id, defaults) : null)

  function type(id: RequirementUnitId, column: RequirementColumn, value: string) {
    setUnitOpen(id, true)
    onChange(column, value)
  }

  function control(id: RequirementUnitId, column: RequirementColumn) {
    const props = {
      id: column, name: column, value: own[column], autoFocus: focusOn === id,
      onChange: (e: { target: { value: string } }) => type(id, column, e.target.value),
    }
    switch (id) {
      case 'ojt_days':
        // No max: a stored out-of-range number must not stop the browser saving an unrelated edit; the server checks a new one.
        return <Input {...props} className={TAP_MD} type="number" min="0" />
      case 'min_years_experience':
        return <Input {...props} className={TAP_MD} type="number" min="0" step="0.5" placeholder="No minimum" />
      case 'additional_req':
        return <Textarea {...props} className={TAP_MD} rows={3} />
      case 'uniform_type':
        return (
          <OptionListCombobox
            listKey="uniform_type"
            id={column}
            // pii-read: open-columns — names the record an option undo restored; nothing is queried with it
            boundRecord={detachmentId ? { table: 'detachments', id: detachmentId } : undefined}
            name={column}
            ariaLabel="Uniform Type"
            placeholder="— None —"
            value={own[column]}
            options={uniformOptions}
            canAdd={uniformPerms.canAdd}
            canManage={uniformPerms.canManage}
            degraded={uniformDegraded}
            onBusyChange={onUniformBusyChange}
            onChange={(v) => { type(id, column, v); onDirty() }}
          />
        )
      default:
        return <Input {...props} className={TAP_MD} type="text" placeholder={id === 'height_req' ? 'e.g. 5\'4" and above' : id === 'education_req' ? 'e.g. College level' : undefined} />
    }
  }

  function textUnit(id: RequirementUnitId, label: string, column: RequirementColumn) {
    const theirs = clientText(id)
    const mine = own[column].trim() !== ''
    const following = !mine && theirs !== null && !open.has(id)
    const help = HELP[id]
    return (
      <div key={id} role="group" aria-label={`${label} requirement`} className={cn('min-w-0', id === 'additional_req' && 'sm:col-span-2')}>
        {following ? (
          <>
            <span className={LABEL}>{label}</span>
            <input type="hidden" name={column} value="" />
            <p className="mb-1 break-words text-sm text-foreground">{theirs}</p>
            <div className="flex flex-wrap items-center gap-2">
              <StatusChip tone="neutral">Same as client</StatusChip>
              {/* Carries the field's name, so a jump to the field lands on it. */}
              <Button type="button" variant="outline" size="sm" name={column} className={ACTION}
                onClick={() => { setUnitOpen(id, true); setFocusOn(id); onChange(column, theirs); onDirty() }}>
                Change for this detachment
              </Button>
            </div>
          </>
        ) : (
          <>
            <label htmlFor={column} className={LABEL}>{label}</label>
            {control(id, column)}
            {(mine || theirs !== null) && (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {mine && <StatusChip tone="info">Only this detachment</StatusChip>}
                {theirs !== null && (
                  <>
                    <Button type="button" variant="outline" size="sm" className={ACTION}
                      onClick={() => { setUnitOpen(id, false); setFocusOn(null); onChange(column, ''); onDirty() }}>
                      Use client&apos;s
                    </Button>
                    <span className={NOTE}>{mine ? `Client: ${theirs}` : `Left empty, this follows the client: ${theirs}`}</span>
                  </>
                )}
              </div>
            )}
          </>
        )}
        {help && <p className={cn(NOTE, 'mt-1')}>{help}</p>}
      </div>
    )
  }

  function flagUnit(id: RequirementUnitId, label: string, column: RequirementColumn) {
    const followLabel = defaultsState === 'none' ? 'Not set'
      : defaultsState === 'ready' ? `Same as client (${clientText(id) ?? 'not set'})` : 'Same as client'
    return (
      <div key={id} role="group" aria-label={`${label} requirement`} className="min-w-0 space-y-2">
        <div>
          <label htmlFor={column} className={LABEL}>{label}</label>
          <select id={column} name={column} value={own[column]} onChange={(e) => onChange(column, e.target.value)} className={SELECT}>
            <option value="">{followLabel}</option>
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        </div>
        {id === 'lady_guard' && own.lady_guard_required === 'true' && (
          <div>
            <label htmlFor="lg_height_req" className={LABEL}>Height (LG)</label>
            <Input type="text" id="lg_height_req" name="lg_height_req" value={own.lg_height_req} placeholder={'e.g. 5\'3" and above'}
              onChange={(e) => onChange('lg_height_req', e.target.value)} className={TAP_MD} />
            {!own.lg_height_req.trim() && defaults?.lady_guard_required && defaults.lg_height_req && (
              <p className={cn(NOTE, 'mt-1')}>Left empty, no height is asked here (the client asks {defaults.lg_height_req}).</p>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {clientId && (
        <Link href={`/dashboard/admin/clients/companies/requirements?client=${clientId}`} target="_blank" rel="noopener noreferrer"
          className={cn(TAP_MD, 'inline-flex items-center break-words text-sm text-link underline')}>
          Open {clientName}&apos;s requirements
        </Link>
      )}
      {defaultsState === 'failed' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-danger-bg px-3 py-2 text-sm text-danger-fg">
          <span>{loadError}</span>
          <Button type="button" variant="outline" size="sm" className={ACTION} onClick={onRetry}>Retry</Button>
        </div>
      )}
      {companyChanged && defaultsState === 'ready' && (
        <p role="status" className="rounded-md bg-info-bg px-3 py-2 text-sm text-info-fg">
          Fields marked Same as client now follow {clientName}.
        </p>
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {REQUIREMENT_UNITS.map(({ id, label, columns }) => (
          id === 'ojt_allowance' || id === 'lady_guard' || id === 'iot_required' || id === 'ppe_exposed'
            ? flagUnit(id, label, columns[0])
            : textUnit(id, label, columns[0])
        ))}
      </div>
    </div>
  )
}
