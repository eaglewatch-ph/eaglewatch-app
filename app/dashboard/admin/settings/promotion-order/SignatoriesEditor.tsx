'use client'

import { startTransition, useActionState, useState } from 'react'
import { unstable_rethrow } from 'next/navigation'
import { saveSignatories } from './actions'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export interface Signatory {
  id?: string
  role_label: string
  name: string
  title: string
}

const COMMON_ROLES = [
  'Prepared By',
  'Recommended By',
  'Noted By',
  'Approved By',
  'Reviewed By',
  'Endorsed By',
]

const TEXT_INPUT = cn(
  'w-full border border-gray-300 rounded-md px-3 py-1.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500',
  TAP_MD,
)

export default function SignatoriesEditor({
  initial,
  canEdit = true,
}: {
  initial: Signatory[]
  canEdit?: boolean
}) {
  const [rows, setRows] = useState<Signatory[]>(
    initial.length > 0 ? initial : [
      { role_label: 'Prepared By', name: '', title: '' },
    ]
  )
  const safeRefresh = useSafeRefresh()
  const [state, formAction, isPending] = useActionState(async (prev: Awaited<ReturnType<typeof saveSignatories>>, fd: FormData) => {
    try {
      return await saveSignatories(prev, fd)
    } catch (e) {
      unstable_rethrow(e)
      addBreadcrumbLazy('action.rejected', 'settings:signatories:save')
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      return { error: actionFailureText(e, maybeDoneText('Save', 'saved')) }
    }
  }, {})
  // The list as this editor was opened, or as it last saved it: a save over anything else is refused.
  const [expected, setExpected] = useState(() => initial.map(({ role_label, name, title }) => ({ role_label, name, title })))
  const [seenState, setSeenState] = useState(state)
  if (state !== seenState) {
    setSeenState(state)
    if (state.saved) setExpected(state.saved)
  }

  function update(i: number, patch: Partial<Signatory>) {
    setRows((prev) => prev.map((r, idx) => idx === i ? { ...r, ...patch } : r))
  }
  function move(i: number, dir: -1 | 1) {
    const j = i + dir
    if (j < 0 || j >= rows.length) return
    setRows((prev) => {
      const next = [...prev]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })
  }
  function add() {
    setRows((prev) => [...prev, { role_label: 'Approved By', name: '', title: '' }])
  }
  function remove(i: number) {
    setRows((prev) => prev.filter((_, idx) => idx !== i))
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fd = new FormData(e.currentTarget)
    startTransition(() => { formAction(fd) })
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      {!canEdit && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Read-only — only the SuperAdmin can edit promotion order signatories.
        </div>
      )}
      <input type="hidden" name="expected" value={JSON.stringify(expected)} />
      <fieldset disabled={!canEdit} className="contents">
      <datalist id="po-roles">
        {COMMON_ROLES.map((r) => <option key={r} value={r} />)}
      </datalist>

      <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="grid grid-cols-[1fr_1fr_1fr_auto_auto] gap-2 px-3 py-2 bg-slate-50 border-b border-slate-200 text-[11px] uppercase tracking-wide font-semibold text-slate-500">
          <span>Role label</span>
          <span>Name</span>
          <span>Title</span>
          <span className="text-center">Order</span>
          <span></span>
        </div>
        {rows.length === 0 && (
          <p className="px-3 py-4 text-sm text-slate-400 italic">
            No signatories — the Promotion Order will fall back to the built-in default roles
            (Deployment Manager / Operations Manager / Accounting Manager / Comptroller / President), with blank names.
          </p>
        )}
        {rows.map((row, i) => (
          <div
            key={i}
            className="grid grid-cols-[1fr_1fr_1fr_auto_auto] gap-2 px-3 py-2 border-b border-slate-100 last:border-0 items-center"
          >
            <input
              type="text"
              list="po-roles"
              name="role_label"
              value={row.role_label}
              onChange={(e) => update(i, { role_label: e.target.value })}
              placeholder="e.g. Prepared By"
              className={TEXT_INPUT}
            />
            <input
              type="text"
              name="name"
              value={row.name}
              onChange={(e) => update(i, { name: e.target.value })}
              placeholder="Full name"
              className={TEXT_INPUT}
            />
            <input
              type="text"
              name="title"
              value={row.title}
              onChange={(e) => update(i, { title: e.target.value })}
              placeholder="e.g. Deployment Manager"
              className={TEXT_INPUT}
            />
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => move(i, -1)}
                disabled={i === 0}
                className={cn(TAP_ICON_MD, 'px-1.5 py-1 text-slate-400 hover:text-slate-700 disabled:opacity-30')}
                aria-label="Move up"
              >
                ↑
              </button>
              <button
                type="button"
                onClick={() => move(i, 1)}
                disabled={i === rows.length - 1}
                className={cn(TAP_ICON_MD, 'px-1.5 py-1 text-slate-400 hover:text-slate-700 disabled:opacity-30')}
                aria-label="Move down"
              >
                ↓
              </button>
            </div>
            <button
              type="button"
              onClick={() => remove(i)}
              className={cn(TAP_ICON_MD, 'text-slate-400 hover:text-red-500 text-xl px-2')}
              aria-label="Remove signatory"
            >
              ×
            </button>
          </div>
        ))}
      </div>

      <button
        type="button"
        onClick={add}
        className={cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-800 font-medium')}
      >
        + Add signatory
      </button>

      {state?.error && <p className="text-sm text-red-600">{state.error}</p>}
      {state?.ok && <p className="text-sm text-green-600">Saved.</p>}

      <div className="pt-3 border-t border-slate-200 flex items-center justify-between">
        <p className="text-xs text-slate-500">
          {rows.length} signator{rows.length === 1 ? 'y' : 'ies'} · changes apply to every Promotion Order generated after Save.
        </p>
        <button
          type="submit"
          disabled={isPending}
          className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}
        >
          {isPending ? 'Saving…' : 'Save Signatories'}
        </button>
      </div>
      </fieldset>
    </form>
  )
}
