'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { ROLES, getRoleLabel } from '@/lib/roles'
import type { UserRole } from '@/types/auth'
import { bulkDeleteAccounts, bulkAssignRole, bulkPromoteToAdmin, type BulkResult } from './actions'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * Floating bulk-action bar for a Manage Users section. Action is fixed per
 * section (delete for Pending/Unlinked, assign-role for Admin/Linked). The
 * destructive delete is gated behind an AlertDialog. On completion it clears
 * the selection and refreshes so the table reflects the new state.
 */
export default function BulkActionBar({
  action,
  selectedIds,
  formSubmittedAtById = {},
  onClear,
  onClearIds,
  canPromote = false,
}: {
  action: 'delete' | 'assign-role'
  selectedIds: string[]
  // Delete only: the profile-setup stamp each selected row SHOWED (null = unsubmitted). A row missing here is sent as null, so a
  // submitted account is refused as changed rather than deleted.
  formSubmittedAtById?: Record<string, string | null>
  onClear: () => void
  // Removes just these ids from the selection: the refresh behind a bulk action can land after the user picked other rows.
  onClearIds: (ids: string[]) => void
  // Owner-only: also offer "Make admin" (Department Manager + activate) on this
  // section's selection, regardless of the primary action.
  canPromote?: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [role, setRole] = useState<UserRole>('guard')
  const n = selectedIds.length

  function report(res: BulkResult, verb: string) {
    const parts: string[] = []
    if (res.ok > 0) parts.push(`${res.ok} ${verb}`)
    if (res.skipped > 0) parts.push(`${res.skipped} skipped`)
    if (res.failed > 0) parts.push(`${res.failed} failed`)
    const summary = parts.join(', ') || 'No changes'
    if (res.failed > 0) {
      toast.error(summary, { description: res.errors.join(' · ') })
    } else {
      toast.success(summary)
    }
  }

  // A REJECTED bulk call may have processed some rows: fixed sentence, breadcrumb, one probed repaint (h34). The selection is kept so the admin sees
  // what is left after the repaint. Awaited inside the transition: the bar stays locked until the refresh is decided.
  async function rejected(e: unknown, crumb: string, verb: string, done: string) {
    addBreadcrumbLazy('action.rejected', `admin-users:${crumb}`)
    toast.error(actionFailureText(e, maybeDoneText(verb, done)))
    if (!isSignedOutRejection(e)) await safeRefresh()
  }

  function runDelete() {
    const submitted = [...selectedIds]
    startTransition(async () => {
      try {
        const res = await bulkDeleteAccounts(selectedIds.map((id) => ({ id, formSubmittedAt: formSubmittedAtById[id] ?? null })))
        noteServerReached() // the repaint below covers an owed refresh
        report(res, 'deleted')
        // Awaited: the bar stays mounted (its toast / Retry survive) and locked through the probe; the submitted rows leave the selection when the refresh is issued.
        await safeRefresh({ startTransition, onRefreshed: () => onClearIds(submitted) })
      } catch (e) {
        if (isNextRedirect(e)) return
        await rejected(e, 'bulk-delete', 'Delete', 'deleted')
      }
    })
  }

  function runAssign() {
    const submitted = [...selectedIds]
    startTransition(async () => {
      try {
        const res = await bulkAssignRole(selectedIds, role)
        noteServerReached() // the repaint below covers an owed refresh
        report(res, `assigned “${getRoleLabel(role)}”`)
        // Awaited: the bar stays mounted (its toast / Retry survive) and locked through the probe; the submitted rows leave the selection when the refresh is issued.
        await safeRefresh({ startTransition, onRefreshed: () => onClearIds(submitted) })
      } catch (e) {
        if (isNextRedirect(e)) return
        await rejected(e, 'bulk-assign-role', 'Assign role', 'assigned')
      }
    })
  }

  function runPromote() {
    const submitted = [...selectedIds]
    startTransition(async () => {
      try {
        const res = await bulkPromoteToAdmin(selectedIds)
        noteServerReached() // the repaint below covers an owed refresh
        report(res, 'promoted to admin')
        // Awaited: the bar stays mounted (its toast / Retry survive) and locked through the probe; the submitted rows leave the selection when the refresh is issued.
        await safeRefresh({ startTransition, onRefreshed: () => onClearIds(submitted) })
      } catch (e) {
        if (isNextRedirect(e)) return
        await rejected(e, 'bulk-promote', 'Promote', 'promoted')
      }
    })
  }

  const PromoteButton = canPromote ? (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <button
          type="button"
          disabled={pending || n === 0}
          className={cn(TAP_MD, 'text-xs font-semibold rounded-md px-3 py-1.5 bg-purple-600 text-white hover:bg-purple-700 disabled:opacity-50')}
        >
          Make admin
        </button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Make {n} account{n === 1 ? '' : 's'} admin?</AlertDialogTitle>
          <AlertDialogDescription>
            Each selected account is granted <span className="font-medium">Department Manager</span> (the
            standard admin tier) and <span className="font-medium">activated</span> — no guard code needed.
            Accounts that are already admins are skipped. Fine-tune departments afterward in Admin Classifications.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={TAP_MD}>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={runPromote} className={cn(TAP_MD, 'bg-purple-600 text-white hover:bg-purple-700')}>
            Make admin
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  ) : null

  return (
    <div className="sticky bottom-3 z-30 mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-gray-300 bg-white/95 px-4 py-2.5 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-white/80">
      <span className="text-sm font-semibold text-gray-900">{n} selected</span>
      <button
        type="button"
        onClick={onClear}
        className={cn(TAP_MD, 'text-xs text-gray-500 hover:text-gray-800 underline')}
      >
        Clear
      </button>

      <div className="ml-auto flex flex-wrap items-center gap-2">
        {action === 'assign-role' ? (
          <>
            <label className="text-xs text-gray-500">Assign role</label>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as UserRole)}
              disabled={pending}
              className={cn(TAP_SELECT_MD, 'text-base md:text-xs border border-gray-300 rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-blue-500')}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>{getRoleLabel(r)}</option>
              ))}
            </select>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <button
                  type="button"
                  disabled={pending || n === 0}
                  className={cn(TAP_MD, 'text-xs font-semibold rounded-md px-3 py-1.5 bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50')}
                >
                  Apply
                </button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Assign “{getRoleLabel(role)}” to {n} account{n === 1 ? '' : 's'}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    The role is <span className="font-medium">added</span> to each selected account; existing
                    roles are kept. Accounts that already have it are skipped.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel className={TAP_MD}>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={runAssign} className={TAP_MD}>Assign role</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            {PromoteButton}
          </>
        ) : (
          <>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <button
                type="button"
                disabled={pending || n === 0}
                className={cn(TAP_MD, 'text-xs font-semibold rounded-md px-3 py-1.5 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50')}
              >
                Delete {n} account{n === 1 ? '' : 's'}
              </button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete {n} account{n === 1 ? '' : 's'}?</AlertDialogTitle>
                <AlertDialogDescription>
                  This permanently removes the selected sign-in account{n === 1 ? '' : 's'} (auth + profile).
                  Only pending signups not linked to an employee are deleted; any other account is skipped with the reason. This cannot be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel className={TAP_MD}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={runDelete}
                  className={cn(TAP_MD, 'bg-red-600 text-white hover:bg-red-700')}
                >
                  Delete {n}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          {PromoteButton}
          </>
        )}
      </div>
    </div>
  )
}
