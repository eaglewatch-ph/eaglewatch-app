// components/reports/AssignOwnerDialog.tsx
'use client'
import { useEffect, useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { TAP_ALWAYS, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { assignMode } from '@/lib/critical-incidents/owner'
import type { AssignableUser } from '@/app/dashboard/reports/securityassistant/critical-incident/assign-actions'
import { actionFailureText } from '@/lib/ui/failure-text'

type Props = {
  /** One id (row / page) or many (bulk bar). */
  ids: string[]
  assignedTo: string | null
  viewerId: string
  isAdmin: boolean
  /** Lets a non-admin "take" a case. False for a viewer who
   *  is neither SA nor admin (e.g. a supervisor, D15b) — see assignMode. */
  isSa: boolean
  /** Who filed the case. An SA can only take a case they filed (RLS) — pass
   *  null when the surface cannot tell (an SA then gets no control). */
  submittedBy: string | null
  users: AssignableUser[]
  /** Resolves when the server confirmed the write; the caller refreshes its view. */
  onAssign: (ids: string[], userId: string | null) => Promise<{ ok: true; updated: number } | { error: string }>
  /** Compact = the text-link style used in table rows; default = bordered button. */
  variant?: 'button' | 'compact'
  className?: string
}

/** Admins: "Assign…" opens a picker (assign anyone or clear). SAs: a one-tap
 *  "Take this case" on a case they filed that is not already theirs; nothing otherwise. */
export default function AssignOwnerDialog({ ids, assignedTo, viewerId, isAdmin, isSa, submittedBy, users, onAssign, variant = 'button', className }: Props) {
  const mode = assignMode({ isAdmin, isSa, viewerId, assignedTo, submittedBy })
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState<string>(assignedTo ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { if (open) { setChoice(assignedTo ?? ''); setError(null) } }, [open, assignedTo])

  // One cn() with the variant chosen inside it, rather than a ternary of two
  // cn() calls: TAP_ALWAYS is stated once instead of twice, and lint:tap's
  // localClassConsts only expands a `const x = cn(...)` right-hand side — a
  // ternary defeats it and the button reads as having no tap target at all.
  const triggerCls = cn(
    variant === 'compact'
      ? 'text-[11px] font-medium text-gray-400 hover:text-blue-600 transition-colors'
      : 'px-3 py-1.5 text-xs font-medium text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors',
    TAP_ALWAYS,
    className,
  )

  async function run(userId: string | null) {
    setBusy(true); setError(null)
    // try/finally, not a bare await: onAssign is a SERVER ACTION, and server
    // actions REJECT (a deploy invalidates the action ids baked into an open
    // tab, and the action itself throws on an authorization denial). Without
    // this the throw skipped setBusy(false) and left every control in the
    // dialog disabled until a reload — the visible half of Codex review
    // 2026-09-11 finding 10, where a supervisor's refused 'Take this case'
    // stuck permanently.
    try {
      const res = await onAssign(ids, userId)
      if ('error' in res) { setError(res.error); return }
      setOpen(false)
    } catch (e) {
      setError(actionFailureText(e, 'Could not reassign — reload the page and try again.'))
    } finally {
      setBusy(false)
    }
  }

  if (mode === 'none') return null
  if (mode === 'take') {
    // The take has no dialog to hold an error, so it renders under the button.
    // Before this, a refused take (0 rows: trashed, or the case changed hands)
    // set `error` and nothing showed it — the button just stopped spinning.
    return (
      <span className="inline-flex flex-col items-start gap-0.5">
        <button type="button" disabled={busy} onClick={() => run(viewerId)} className={triggerCls}>
          {busy ? 'Taking…' : 'Take this case'}
        </button>
        {error && <span role="alert" className="text-[11px] text-red-600">{error}</span>}
      </span>
    )
  }

  const count = ids.length
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={triggerCls}>Assign…</button>
      <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) setOpen(false) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Assign {count === 1 ? 'this case' : `${count} cases`}</DialogTitle>
            <DialogDescription>The owner is notified in the app and by email (unless they turned that off).</DialogDescription>
          </DialogHeader>
          <label className="block text-xs font-medium text-gray-600">
            Owner
            <select value={choice} onChange={(e) => setChoice(e.target.value)}
              className={cn(TAP_SELECT_MD, 'mt-1 w-full rounded border border-gray-300 bg-white px-2 text-base md:text-sm')}>
              <option value="">Unowned</option>
              <optgroup label="Officers">
                {users.filter((u) => u.roleTag === 'admin').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </optgroup>
              <optgroup label="Security Assistants">
                {users.filter((u) => u.roleTag === 'sa').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </optgroup>
            </select>
          </label>
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="button" className={TAP_ALWAYS} disabled={busy} onClick={() => run(choice || null)}>
              {busy ? 'Saving…' : choice ? 'Assign' : 'Clear owner'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
