'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { TAP_MD } from '@/lib/ui/tap-target'
import { describeChange } from '@/lib/option-lists/undo-format'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import type { ChangeRow, ManagedResult } from '@/lib/option-lists/types'

const DEFAULT_DESCRIPTION = 'Every rename, merge and delete is kept here. Undo the newest change first.'
const LOAD_FAILED = 'Couldn’t load the changes — try again.'

// Absolute, not relative: it needs no clock, so it cannot drift between server and client render.
// Date and time through the shared formatter: one toLocaleString joins them differently on Safari (#418).
const when = (iso: string) => formatPhtDateTime(iso, 'medium')

const records = (n: number) => (n === 1 ? '1 record' : `${n} records`)

/**
 * The per-list history: every journalled rename, merge and delete, newest first, each undoable once
 * (newest first) after a confirm. Used inside ManagedCombobox and standalone on the admin pages.
 */
export function RecentChangesDialog({
  open,
  onOpenChange,
  title,
  description = DEFAULT_DESCRIPTION,
  fetchChanges,
  undo,
  busy = false,
  refreshKey,
  onCloseAutoFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  /** Under the title. Default: every rename, merge and delete; a list that journals less says so. */
  description?: string
  fetchChanges: () => Promise<ManagedResult<{ changes: ChangeRow[] }>>
  /** Runs the caller's undo flow; resolves true when the undo succeeded. */
  undo: (changeId: number) => Promise<boolean>
  /** An undo is running elsewhere (the toast): hold every action. */
  busy?: boolean
  /** Changing this while open re-reads the rows: a change was made through some other door (a toast Undo). */
  refreshKey?: number
  /** Where focus goes when the dialog closes (the host passes its trigger). */
  onCloseAutoFocus?: (e: Event) => void
}) {
  const [rows, setRows] = useState<ChangeRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ChangeRow | null>(null)
  const [working, setWorking] = useState(false)
  // Hosts usually pass an inline fetchChanges; reading it through a ref keeps the load keyed on `open` alone.
  const fetchRef = useRef(fetchChanges)
  fetchRef.current = fetchChanges
  // Only the newest request may write: a slow earlier response must not overwrite a later one.
  const reqRef = useRef(0)

  const load = useCallback(async () => {
    const req = ++reqRef.current
    let res: Awaited<ReturnType<typeof fetchChanges>>
    try {
      res = await fetchRef.current()
    } catch {
      res = { ok: false, error: LOAD_FAILED }
    }
    if (req !== reqRef.current) return
    if (res.ok) {
      setRows(res.changes)
      setError(null)
    } else {
      setError(res.error)
    }
  }, [])

  useEffect(() => {
    if (!open) {
      reqRef.current++
      setRows(null)
      setError(null)
      setConfirm(null)
      setWorking(false)
      return
    }
    void load()
  }, [open, load, refreshKey])

  function retry() {
    setError(null)
    setRows(null)
    void load()
  }

  const disabled = busy || working

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          if (!o && working) return // not mid-undo
          onOpenChange(o)
        }}
      >
        <DialogContent className="sm:max-w-xl" onCloseAutoFocus={onCloseAutoFocus}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="max-h-[60dvh] overflow-y-auto">
            {error ? (
              <div className="space-y-2">
                <p role="alert" className="text-sm text-red-600">{error}</p>
                <button
                  type="button"
                  onClick={retry}
                  className={`inline-flex items-center rounded-md border border-gray-300 px-3 text-sm text-gray-700 hover:bg-gray-50 ${TAP_MD}`}
                >
                  Try again
                </button>
              </div>
            ) : rows === null ? (
              <p role="status" className="text-sm text-gray-500">Loading…</p>
            ) : rows.length === 0 ? (
              <p className="text-sm text-gray-500">No changes yet.</p>
            ) : (
              <ul className="space-y-2">
                {rows.map((c) => {
                  const undone = c.undoneAt != null
                  const canUndo = !undone && c.action !== 'undo' && c.blockedBy == null
                  return (
                    <li
                      key={c.id}
                      className={`flex items-start gap-3 rounded-md border border-gray-200 p-3 ${undone ? 'opacity-60' : ''}`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="text-sm font-medium text-gray-900 break-words">{describeChange(c)}</p>
                        <p className="text-xs text-gray-500">
                          {`#${c.id} · ${c.actorName ?? 'System'} · ${when(c.createdAt)}`}
                          {' '}
                          <span className="whitespace-nowrap">{records(c.totalAffected)}</span>
                        </p>
                        {undone && (
                          <p className="text-xs text-gray-500">
                            {`Undone by ${c.undoneByName ?? 'System'} · ${when(c.undoneAt as string)}`}
                          </p>
                        )}
                        {!undone && c.action !== 'undo' && c.blockedBy != null && (
                          <p className="text-xs text-amber-700">{`Undo the newer change (#${c.blockedBy}) first`}</p>
                        )}
                      </div>
                      {canUndo && (
                        <button
                          type="button"
                          aria-label={`Undo: ${describeChange(c)}`}
                          disabled={disabled}
                          onClick={() => setConfirm(c)}
                          className={`inline-flex shrink-0 items-center rounded-md border border-gray-300 px-3 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 ${TAP_MD}`}
                        >
                          Undo…
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={confirm !== null}
        onOpenChange={(o) => {
          if (!o && !working) setConfirm(null)
        }}
      >
        <AlertDialogContent size="sm">
          {confirm && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Undo this change?</AlertDialogTitle>
                <AlertDialogDescription>
                  {`${describeChange(confirm)}. Records edited since will be left as they are.`}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel type="button" disabled={disabled} className={TAP_MD}>
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  type="button"
                  disabled={disabled}
                  onClick={async (e) => {
                    e.preventDefault()
                    setWorking(true)
                    try {
                      await undo(confirm.id)
                    } catch {
                      // The caller's flow reports its own failures; never let a throw escape the click.
                    }
                    setWorking(false)
                    setConfirm(null)
                    void load()
                  }}
                  className={TAP_MD}
                >
                  Undo
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
