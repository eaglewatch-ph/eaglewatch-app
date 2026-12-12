'use client'

import { useState } from 'react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { setClientHeadSas } from './actions'
import type { HeadSaRow } from './head-sa-row'
import { actionFailureText } from '@/lib/ui/failure-text'

export type { HeadSaRow }

/** The warning (if any) shown under a chip. Most severe first; one line per chip. */
export function headSaWarning(r: HeadSaRow): string | null {
  // Never draw a verdict from flags the server has not vouched for.
  if (r.unverified === 'unsaved') return 'Save to check login'
  if (r.unverified === 'unavailable') return 'Login status unavailable — reload to check'
  if (r.status != null && (EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(r.status)) {
    return 'Not active — no effect'
  }
  // The DB helper requires employees.employee_type = 'sa'.
  if (r.employeeType !== 'sa') return 'Not an SA — no effect'
  if (!r.linked) return 'No login linked — no effect'
  if (!r.hasUsableLogin) return 'No active SA login — no effect'
  if (r.hasSupervisorRole === false) return "Login lacks the supervisor role — UIR edits won't work"
  return null
}

const byName = (a: HeadSaRow, b: HeadSaRow) => a.fullName.localeCompare(b.fullName)

type HeadSaEditorProps = {
  clientId: string
  clientName: string
  /** null = the grants could not be loaded: editing is locked, because a save REPLACES the whole set. */
  initial: HeadSaRow[] | null
  canEdit: boolean
}

/**
 * `rows` is seeded from `initial` ONCE, so a later null -> loaded rerender (a failed load that recovers on the
 * next revalidate, e.g. after a client logo save) would unlock the editor on rows=[] and Save would erase the
 * grants that did load. Keying the inner editor on availability remounts it on that transition, so it re-seeds.
 * A loaded -> loaded rerender keeps the key, so unsaved chip edits survive an unrelated revalidate.
 */
export default function HeadSaEditor(props: HeadSaEditorProps) {
  return <HeadSaEditorInner key={props.initial === null ? 'unavailable' : 'loaded'} {...props} />
}

function HeadSaEditorInner({ clientId, clientName, initial, canEdit }: HeadSaEditorProps) {
  const unavailable = initial === null
  const [rows, setRows] = useState<HeadSaRow[]>(initial ?? [])
  // Per-component busy state: a page-wide transition would freeze the whole clients table.
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  // Remount key: resets the picker's visible selection after each pick.
  const [pickerKey, setPickerKey] = useState(0)

  function add(e: { id: string; full_name: string; status: string | null }) {
    setSaved(false)
    setError(null)
    setRows((prev) =>
      prev.some((r) => r.employeeId === e.id)
        ? prev
        : [...prev, {
            employeeId: e.id, fullName: e.full_name, employeeType: 'sa', status: e.status ?? null,
            // Client-side only: not yet checked against the server, so no flag may claim a verdict.
            hasSupervisorRole: null, linked: false, hasUsableLogin: false, unverified: 'unsaved',
          }],
    )
    setPickerKey((k) => k + 1)
  }

  function remove(employeeId: string) {
    setSaved(false)
    setError(null)
    setRows((prev) => prev.filter((r) => r.employeeId !== employeeId))
  }

  async function save() {
    if (unavailable) return
    setPending(true)
    setError(null)
    setSaved(false)
    try {
      // The action revalidates the page itself; no router.refresh() on top of it.
      const res = await setClientHeadSas(clientId, rows.map((r) => r.employeeId))
      if ('error' in res) {
        setError(res.error)
        return
      }
      // The server recomputed every row (login warnings included). A row it could not re-read comes
      // back without a name; keep the one this editor already knows.
      const known = new Map(rows.map((r) => [r.employeeId, r.fullName]))
      setRows(
        res.data
          .map((r) => (r.unverified === 'unavailable' ? { ...r, fullName: known.get(r.employeeId) ?? r.fullName } : r))
          .sort(byName),
      )
      setSaved(true)
    } catch (e) {
      setError(actionFailureText(e, 'Could not save the head SA list — try again.'))
    } finally {
      setPending(false)
    }
  }

  return (
    <section
      aria-label={`Head SA for ${clientName}`}
      className="space-y-2 rounded-lg border border-gray-200 bg-white p-4"
    >
      <h3 className="text-sm font-semibold text-gray-800">Head SA</h3>
      <p className="text-xs text-gray-500">
        A head SA acts as SA for every store of this client (DMC, sound-off, UIR, Manpower, store groups).
        Payroll and store assignments don&apos;t change.
      </p>

      {unavailable ? (
        <p role="alert" className="text-sm text-red-600">
          Couldn&apos;t load head SAs — reload the page. Editing is off until they load, so a save can&apos;t erase them.
        </p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-400">No head SA set.</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {rows.map((r) => {
            const warning = headSaWarning(r)
            return (
              <li key={r.employeeId} className="max-w-xs">
                <span className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 pl-3 text-sm text-blue-900">
                  {r.fullName}
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => remove(r.employeeId)}
                      disabled={pending || unavailable}
                      aria-label={`Remove ${r.fullName} as head SA`}
                      className={cn(TAP_MD, 'inline-flex items-center justify-center rounded-full px-2 text-blue-700 hover:text-blue-900 disabled:opacity-50')}
                    >
                      ×
                    </button>
                  )}
                </span>
                {warning && (
                  <p className={cn('mt-0.5 pl-1 text-xs', r.unverified === 'unavailable' ? 'text-gray-500' : 'text-amber-700')}>{warning}</p>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {canEdit && (
        <div className="space-y-2 pt-1">
          {/* EmployeePicker has no disabled prop; a disabled fieldset disables every control inside it. */}
          <fieldset disabled={pending || unavailable} className="m-0 min-w-0 border-0 p-0">
            <EmployeePicker
              key={pickerKey}
              name="head_sa_add"
              placeholder="Add head SA…"
              searchOpts={{ employeeTypes: ['sa'] }}
              onChange={(e) => { if (e) add(e) }}
            />
          </fieldset>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={save}
              disabled={pending || unavailable}
              className={cn(TAP_MD, 'rounded-lg bg-yellow-600 px-4 py-1.5 text-sm text-white hover:bg-yellow-700 disabled:opacity-50')}
            >
              {pending ? 'Saving…' : 'Save head SAs'}
            </button>
            {saved && <span role="status" className="text-sm text-green-700">Saved</span>}
            {error && <span role="alert" className="text-sm text-red-600">{error}</span>}
          </div>
        </div>
      )}
    </section>
  )
}
