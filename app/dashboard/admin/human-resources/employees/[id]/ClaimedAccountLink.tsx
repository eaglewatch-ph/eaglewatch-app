'use client'

import { useState } from 'react'
import LinkAccountConfirmDialog from '@/app/dashboard/admin/users/LinkAccountConfirmDialog'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/**
 * One-click "link this claiming account to the employee" button. Opens the same
 * confirmation the Manage Users page uses (LinkAccountConfirmDialog), which
 * shows the roles the link grants and removes before the admin confirms, runs
 * linkEmployeeByGuardCode (so all its guards apply: terminal-status refusal,
 * single-row-only, role grant, audit) and refreshes the profile so the account
 * moves from "Claimed" up into Login Account(s).
 */
export default function ClaimedAccountLink({
  profileId,
  employeeId,
  guardCode,
  submittedAt,
  email,
  isSuperAdmin = false,
}: {
  profileId: string
  /** The employee profile this button sits on: the link is bound to it, never to whoever holds the code at click time. */
  employeeId: string
  guardCode: string
  /** The account's profile_form_submitted_at as this page showed it; details edited since are refused. */
  submittedAt: string | null
  email: string
  /** The viewer is a super admin: the success toast can then offer Grant admin access for a head-office link. */
  isSuperAdmin?: boolean
}) {
  const [open, setOpen] = useState(false)

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(TAP_MD, 'shrink-0 rounded border border-blue-300 px-2 py-0.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-50')}
      >
        Link
      </button>
      <LinkAccountConfirmDialog
        open={open}
        onOpenChange={setOpen}
        userId={profileId}
        email={email}
        code={guardCode}
        claimedCode={guardCode}
        expectedEmployeeId={employeeId}
        bindPreviewToEmployee
        submittedAt={submittedAt}
        showOpenEmployee={false}
        isSuperAdmin={isSuperAdmin}
      />
    </>
  )
}
