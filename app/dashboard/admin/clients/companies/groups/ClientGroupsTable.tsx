'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { createClientGroup, renameClientGroup, deleteClientGroup } from '../group-actions'
import type { ClientGroup } from '@/types/master-lists'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type GroupRow = ClientGroup & { companies: number }

interface ClientGroupsTableProps {
  groups: GroupRow[]
  /** Affordance only — the three group actions carry their own requireAdminSectionEdit('clients') gate. */
  canEdit: boolean
}

const byName = (a: GroupRow, b: GroupRow) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
// A rate-limited result carries a human `message`; every other failure is a fixed sentence in `error`.
const errorText = (res: { error: string } & { message?: string }) => ('message' in res && res.message ? res.message : res.error)

const GONE = /no longer exists/

const INPUT = cn(TAP_MD, 'text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500')

export default function ClientGroupsTable({ groups, canEdit }: ClientGroupsTableProps) {
  const safeRefresh = useSafeRefresh()
  const [rows, setRows] = useState<GroupRow[]>(groups)
  // rename/delete revalidate this route, so fresh props arrive after a refresh: adopt them (state-from-props, as in
  // ClientsTable). createClientGroup does not revalidate, so the new row is added locally below.
  const [seenGroups, setSeenGroups] = useState(groups)
  const [newName, setNewName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  // The row being confirmed for deletion. `deleteOpen` drives the dialog; `deleteTarget` is kept after it closes so the
  // title/description do not flash empty during the close transition (or when the row vanishes).
  const [deleteTarget, setDeleteTarget] = useState<GroupRow | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<'add' | 'rename' | 'delete' | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (groups !== seenGroups) {
    setSeenGroups(groups)
    setRows(groups)
    // The group being renamed is gone from the fresh rows (deleted by another admin): close its editor.
    if (editingId && !groups.some((g) => g.id === editingId)) setEditingId(null)
  }

  // Focus the rename input when its editor opens.
  useEffect(() => {
    if (editingId) renameInputRef.current?.focus()
  }, [editingId])

  function cancelRename() {
    if (busy === 'rename') return // Cancel is disabled while saving: dismissing mid-save would orphan the request's UI
    setEditingId(null)
  }

  // Escape dismisses the rename editor (same idiom as TenantJrfEditControl); inert mid-save and while the delete
  // dialog is open (the dialog owns Escape then).
  useEffect(() => {
    if (!editingId || deleteOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && busy !== 'rename') setEditingId(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [editingId, deleteOpen, busy])

  // The action REJECTED (stale action id after a deploy, dropped connection, a gate that threw): the write may have
  // landed with only the response lost. Say so, and re-read once — the state-from-props sync adopts the truth.
  // Awaited by the caller's catch, so `busy` (the only lock on the inputs) holds until the refresh settles; delete has no typed input on screen.
  async function reportFailure(e: unknown, verb: string, done: string, step: string) {
    if (isNextRedirect(e)) return // navigating away — no toast
    addBreadcrumbLazy('action.rejected', `client-groups:${step}`)
    const msg = actionFailureText(e, maybeDoneText(verb, done))
    setError(msg)
    toast.error(msg)
    if (!isSignedOutRejection(e)) await safeRefresh(step === 'delete' ? undefined : { message: UNSAVED_EDITS_TOAST_TEXT })
  }

  // `refreshOwed`: noteServerReached() said an earlier rejected call left a refresh owed; a returned error revalidated nothing, so run it here.
  async function fail(res: { error: string } & { message?: string }, refreshOwed: boolean) {
    const msg = errorText(res)
    setError(msg)
    toast.error(msg)
    // "That group no longer exists": another admin removed it. Re-read once so the stale row self-heals. Awaited: `busy` holds until it settles.
    if (GONE.test(msg) || refreshOwed) await safeRefresh()
  }

  async function handleAdd(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    setError(null)
    setBusy('add')
    try {
      const res = await createClientGroup(newName)
      const refreshOwed = noteServerReached() // the server answered; rename / delete revalidate on ok, createClientGroup does not
      if ('error' in res) return await fail(res, refreshOwed)
      setNewName('')
      if (res.existed) {
        toast.info(`${res.name} already exists`)
        // Not in our rows: another admin made it. Re-read for its real company count rather than showing 0.
        if (!rows.some((g) => g.id === res.id) || refreshOwed) await safeRefresh()
        return
      }
      setRows((prev) => (prev.some((g) => g.id === res.id) ? prev : [...prev, { id: res.id, name: res.name, companies: 0 }].sort(byName)))
      toast.success('Group added')
      if (refreshOwed) void safeRefresh() // an earlier rejected add may have landed; createClientGroup revalidated nothing
    } catch (err) {
      await reportFailure(err, 'Add', 'added', 'add')
    } finally {
      setBusy(null)
    }
  }

  function startRename(g: GroupRow) {
    setError(null)
    setEditingId(g.id)
    setEditName(g.name)
  }

  async function handleRename(e: React.FormEvent<HTMLFormElement>, id: string) {
    e.preventDefault()
    if (busy) return
    setError(null)
    setBusy('rename')
    try {
      const res = await renameClientGroup(id, editName)
      const refreshOwed = noteServerReached() // ok revalidates the route: only a returned error can owe a refresh here
      if ('error' in res) return await fail(res, refreshOwed)
      setRows((prev) => prev.map((g) => (g.id === id ? { ...g, name: res.name } : g)).sort(byName))
      setEditingId(null)
      toast.success('Group renamed')
    } catch (err) {
      await reportFailure(err, 'Rename', 'renamed', 'rename')
    } finally {
      setBusy(null)
    }
  }

  async function handleDelete() {
    const id = deleteTarget?.id
    if (!id || busy) return
    setError(null)
    setBusy('delete')
    try {
      const res = await deleteClientGroup(id)
      const refreshOwed = noteServerReached() // as in handleRename
      if ('error' in res) return await fail(res, refreshOwed)
      setRows((prev) => prev.filter((g) => g.id !== id))
      if (editingId === id) setEditingId(null)
      toast.success('Group deleted')
    } catch (err) {
      await reportFailure(err, 'Delete', 'deleted', 'delete')
    } finally {
      setBusy(null)
      setDeleteOpen(false)
    }
  }

  const n = deleteTarget?.companies ?? 0 // read from the retained target, so it is stable while the dialog closes
  const deleteCopy =
    n === 0 ? 'No companies are in it.' : n === 1 ? 'Its 1 company stays, it just loses the group.' : `Its ${n} companies stay, they just lose the group.`

  return (
    <div>
      {canEdit && (
        <form onSubmit={handleAdd} className="mb-4 flex items-center gap-2">
          <input
            aria-label="New group name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            maxLength={120}
            placeholder="New group name"
            className={cn(INPUT, 'flex-1 max-w-sm')}
          />
          <button
            type="submit"
            disabled={busy !== null || !newName.trim()}
            className={cn(TAP_MD, 'text-sm px-4 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50')}
          >
            Add
          </button>
        </form>
      )}
      {error && <div role="alert" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

      <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
        <table className="w-full min-w-max text-sm">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr>
              <th className="text-left px-4 py-3 font-medium text-gray-600 whitespace-nowrap">Group</th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 whitespace-nowrap">Companies</th>
              {canEdit && <th className="text-right px-4 py-3 font-medium text-gray-600">Action</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((g) => (
              <tr key={g.id} className="hover:bg-gray-50">
                <td className="px-4 py-3 text-gray-700">
                  {editingId === g.id ? (
                    <form onSubmit={(e) => handleRename(e, g.id)} className="flex items-center gap-2">
                      <input
                        ref={renameInputRef}
                        aria-label={`New name for ${g.name}`}
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        maxLength={120}
                        className={cn(INPUT, 'w-64')}
                      />
                      <button
                        type="submit"
                        disabled={busy !== null}
                        className={cn(TAP_MD, 'text-xs px-3 py-1 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50')}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={cancelRename}
                        disabled={busy === 'rename'}
                        className={cn(TAP_MD, 'text-xs text-gray-500 hover:text-gray-700 disabled:opacity-50')}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    g.name
                  )}
                </td>
                <td className="px-4 py-3 text-gray-700">
                  <div className="flex items-center gap-4">
                    <Link
                      href={`/dashboard/admin/clients/companies?group=${g.id}`}
                      className={cn(TAP_MD, 'inline-flex items-center px-3 -mx-3 text-blue-600 hover:text-blue-800 hover:underline')}
                    >
                      {g.companies}
                    </Link>
                    <Link
                      href={`/dashboard/admin/clients/detachments?client_group=${g.id}`}
                      aria-label={`Sites in ${g.name}`}
                      className={cn(TAP_MD, 'inline-flex items-center px-3 -mx-3 text-xs text-blue-600 hover:text-blue-800 hover:underline')}
                    >
                      Sites
                    </Link>
                  </div>
                </td>
                {canEdit && (
                  <td className="px-4 py-3 text-right">
                    <div className="flex justify-end gap-2">
                      {/* Off while any add / rename / delete is in flight, like the Add and Save buttons: a delete
                          opened mid-request would get a dead Confirm (handleDelete returns while busy). */}
                      <button aria-label={`Rename ${g.name}`} onClick={() => startRename(g)} disabled={busy !== null} className={cn(TAP_MD, 'text-xs text-blue-600 hover:text-blue-800 font-medium disabled:opacity-50')}>
                        Rename
                      </button>
                      <button
                        aria-label={`Delete ${g.name}`}
                        onClick={() => { setError(null); setDeleteTarget(g); setDeleteOpen(true) }}
                        disabled={busy !== null}
                        className={cn(TAP_MD, 'text-xs text-red-500 hover:text-red-700 font-medium disabled:opacity-50')}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                )}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={canEdit ? 3 : 2} className="px-4 py-8 text-center text-gray-400">
                  {canEdit ? 'No groups yet. Add one above.' : 'No groups yet.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete group ${deleteTarget?.name ?? ''}?`}
        description={deleteCopy}
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={busy === 'delete'}
        onConfirm={handleDelete}
      />
    </div>
  )
}
