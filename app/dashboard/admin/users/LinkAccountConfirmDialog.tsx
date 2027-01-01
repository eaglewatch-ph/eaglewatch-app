'use client'

import { useEffect, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh, type SafeRefreshResult } from '@/lib/ui/safe-refresh'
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
import { Button } from '@/components/ui/button'
import { getRoleLabel, isAdminRole } from '@/lib/roles'
import { operationalRolesLabel } from '@/lib/employees/link-outcome'
import type { UserRole } from '@/types/auth'
import { linkEmployeeByGuardCode, previewLinkByGuardCode, type LinkConfirmation, type LinkPreview } from './actions'
import { tenureText, type ContactUpdate, type NameComparison } from './match-compare'
import { useLinkedRows } from './LinkedRows'
import { PhtDate } from '@/components/datetime/PhtDate'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { employeeStatusText } from '@/lib/employees'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const DETAILS_CHANGED = 'This person just updated their details — reload the page and check them before linking.'
const EMPLOYEE_CHANGED = 'The employee for this code changed — close and confirm again.'
// Long enough to read the result and reach for the next step (same length as the other toasts that carry an action).
const NEXT_STEP_TOAST_MS = 10_000
// How long a queue's next person is on screen before their buttons answer: a link and preview can both return between the two taps of a double tap.
const QUEUE_SETTLE_MS = 500
const ADMIN_CLASSIFICATIONS_HREF = '/dashboard/admin/settings/admin-classifications'

/** The employee profile page, shared by every link to it from the Manage Users screens. */
export function employeeProfileHref(employeeId: string): string {
  return `/dashboard/admin/human-resources/employees/${employeeId}`
}

/** Set by "Link one by one": the dialog shows one account of a fixed list and the list's owner moves it on. Closing (`onOpenChange`) is Stop. */
export type LinkQueueControls = {
  position: number
  total: number
  /** This account is linked: its row leaves and it is counted once. */
  onLinked: (accountId: string) => void
  /** The page needs a repaint when the queue ends (a link that may have landed, or a refresh already owed). */
  onOwed: () => void
  onNext: () => void
  onSkip: () => void
}

interface LinkAccountConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  userId: string
  email: string | null
  /** The guard code to resolve (typed, or the one the account claimed). */
  code: string
  /** The code the account itself claimed at signup, when known. A different `code` is labelled as the admin's entry, with this shown separately. */
  claimedCode?: string | null
  /** The employee the page showed. A code that now resolves to someone else is refused. */
  expectedEmployeeId?: string
  /** The suggestion came from a NAME match (the account typed no code): the preview and the link refuse when the employee already has a login. */
  matchedByName?: boolean
  /** Set only by the employee profile, which names its own employee: the preview then picks that employee when several share the code. Left off, a shared code is refused (an inline pick is only a guess). */
  bindPreviewToEmployee?: boolean
  /** The account's profile_form_submitted_at as the page showed it; details edited since are refused (null = never submitted). */
  submittedAt: string | null
  /** Extra line for the admin, e.g. "this is an admin account" (Manage sheet, privileged targets). */
  warning?: string
  /** Where a failed link is reported. Given ⇒ the dialog closes and reports there; absent ⇒ a toast and the dialog stays open to retry. */
  onError?: (message: string) => void
  /** Runs after the link (or an already-linked answer) succeeded, before the refresh. */
  onLinked?: () => void
  /** Super admins get "Grant admin access" as the next step after a link that gave no guard role (head-office staff). */
  isSuperAdmin?: boolean
  /** False on the employee's own profile, where "Open employee" would point at the page already open. Default true. */
  showOpenEmployee?: boolean
  queue?: LinkQueueControls
}

// One confirmation for every "link this account to the employee behind this
// guard code" button. Linking replaces the account's operational roles with
// the ones the employee's type implies and the admin never picks them, so the
// dialog asks the server what the link WILL do (previewLinkByGuardCode, the same
// resolver the write uses) and shows it before the admin confirms.
export default function LinkAccountConfirmDialog(props: LinkAccountConfirmDialogProps) {
  const { open, onOpenChange } = props
  const [busy, setBusy] = useState(false)
  // Owned here, not in the body: the body unmounts the moment the dialog closes, and a refresh that outlives its hook instance is dropped.
  const safeRefresh = useSafeRefresh()
  // Also owned here, as the body restarts with each account. The account the dialog opened on counts as settled.
  const [settledUserId, setSettledUserId] = useState(props.userId)
  const settling = !!props.queue && settledUserId !== props.userId
  useEffect(() => {
    const timer = setTimeout(() => setSettledUserId(props.userId), QUEUE_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [props.userId])
  return (
    <AlertDialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o) }}>
      <AlertDialogContent>
        {/* Mounted only while open, so every opening starts at "loading" and fetches a fresh preview. Keyed by account: in a queue
            nothing (preview, contact tick, error, a late answer) carries over from one person to the next. */}
        <DialogBody key={props.userId} {...props} busy={busy} setBusy={setBusy} safeRefresh={safeRefresh} settling={settling} />
      </AlertDialogContent>
    </AlertDialog>
  )
}

type PreviewState =
  | { status: 'loading' }
  | { status: 'error'; text: string }
  | { status: 'ready'; data: LinkPreview }

function labels(roles: readonly UserRole[]): string {
  return roles.map((r) => getRoleLabel(r)).join(', ')
}

function DialogBody({
  userId, email, code, claimedCode, expectedEmployeeId, matchedByName, bindPreviewToEmployee, submittedAt, warning, onError, onLinked, isSuperAdmin = false, showOpenEmployee = true, queue, onOpenChange, busy, setBusy, safeRefresh, settling,
}: LinkAccountConfirmDialogProps & { busy: boolean; setBusy: (b: boolean) => void; safeRefresh: () => Promise<SafeRefreshResult>; settling: boolean }) {
  const [isPending, startTransition] = useTransition()
  const [preview, setPreview] = useState<PreviewState>({ status: 'loading' })
  // "Update contact number": pre-ticked whenever the preview offers it (the dialog body remounts on every opening).
  const [updateContact, setUpdateContact] = useState(true)
  // "Turn off this old login": never pre-ticked, and the tick belongs to the preview it was made on, so a new read starts clear.
  const [tickedOn, setTickedOn] = useState<LinkPreview | null>(null)
  const router = useRouter()
  const linkedRows = useLinkedRows()
  const queueMode = !!queue
  // Bumped to read the preview again; `notice` is what stays on screen while it does (a link whose answer never arrived).
  const [attempt, setAttempt] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const boundTo = bindPreviewToEmployee ? expectedEmployeeId : undefined
    // The fourth argument is sent only for a name-matched suggestion.
    const request = queueMode
      ? previewLinkByGuardCode(userId, code, boundTo, false, true)
      : matchedByName ? previewLinkByGuardCode(userId, code, boundTo, true) : previewLinkByGuardCode(userId, code, boundTo)
    request.then((res) => {
      if (cancelled) return
      if ('error' in res) { setPreview({ status: 'error', text: res.error }); return }
      if (expectedEmployeeId && res.data.employee.id !== expectedEmployeeId) {
        setPreview({ status: 'error', text: EMPLOYEE_CHANGED })
        return
      }
      setPreview({ status: 'ready', data: res.data })
    }).catch((e) => {
      if (cancelled) return
      addBreadcrumbLazy('action.rejected', 'admin-users:link-preview')
      setPreview({ status: 'error', text: actionFailureText(e, loadFailedText('the link preview')) })
    })
    return () => { cancelled = true }
  }, [userId, code, expectedEmployeeId, bindPreviewToEmployee, matchedByName, queueMode, attempt])

  // In a queue "already linked" is as good as done: the row leaves and the admin goes on.
  const alreadyLinked = queueMode && preview.status === 'ready' && preview.data.outcome.kind === 'already_linked'
  const onQueueLinked = queue?.onLinked
  useEffect(() => { if (alreadyLinked) onQueueLinked?.(userId) }, [alreadyLinked, onQueueLinked, userId])

  function recheck() {
    setPreview({ status: 'loading' })
    setAttempt((n) => n + 1)
  }

  function report(message: string) {
    if (onError) { onError(message); onOpenChange(false) } else toast.error(message)
  }

  function handleConfirm(employeeId: string, outcome: LinkConfirmation) {
    // The name the admin reviewed came with the preview: confirm THAT version, and refuse when the page now shows another one.
    const reviewed = preview.status === 'ready' ? (preview.data.submittedAt ?? null) : null
    if (preview.status === 'ready' && reviewed !== submittedAt) { report(DETAILS_CHANGED); return }
    setBusy(true)
    startTransition(async () => {
      try {
        const res = queueMode
          ? await linkEmployeeByGuardCode(userId, code, employeeId, outcome, reviewed, false, true)
          : matchedByName
          ? await linkEmployeeByGuardCode(userId, code, employeeId, outcome, reviewed, true)
          : await linkEmployeeByGuardCode(userId, code, employeeId, outcome, reviewed)
        const owed = noteServerReached() // the server answered: drop a stale connection toast (h34)
        if (queue) {
          // No toast and no repaint per person: the queue does both once, at its end. A refusal stays on this person.
          if (owed) queue.onOwed()
          if ('error' in res) { setNotice(null); setPreview({ status: 'error', text: res.error }); return }
          queue.onLinked(userId)
          queue.onNext()
          return
        }
        if ('error' in res) {
          report(res.error)
          if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
          return
        }
        const openEmployee = showOpenEmployee ? { label: 'Open employee', onClick: () => router.push(employeeProfileHref(employeeId)) } : undefined
        const old = res.data.oldLogin
        if (old) {
          // The admin asked for the old login to go off: say what became of it. The employee profile is where it is turned back on.
          const options = { duration: NEXT_STEP_TOAST_MS, ...(openEmployee && { action: openEmployee }) }
          if (old.state === 'off') toast.success('Linked. The old login is off.', options)
          else if (old.state === 'not_off') toast.warning(`Linked. The old login was NOT turned off: ${old.reason}. You can handle it in Multiple logins.`, options)
          else toast.warning('Linked. We could not confirm whether the old login is off: check the employee profile.', options)
        } else if (res.data.outcome === 'already_linked') {
          toast.success('Already linked — nothing changed.', { duration: NEXT_STEP_TOAST_MS, ...(openEmployee && { action: openEmployee }) })
        } else {
          const now = operationalRolesLabel(res.data.roles)
          // A link that gave no guard role is a head-office account: its next step is admin access, which only a super admin can grant (and which an account already holding an admin-tier role has: the result carries its preserved RBAC roles).
          const action = !now && isSuperAdmin && !isAdminRole(res.data.roles) ? { label: 'Grant admin access', onClick: () => router.push(ADMIN_CLASSIFICATIONS_HREF) } : openEmployee
          toast.success(now ? `Linked — now ${now}` : 'Linked — no guard role (head-office access comes from Admin Classifications)', { duration: NEXT_STEP_TOAST_MS, action })
        }
        onLinked?.()
        onOpenChange(false)
        // Linked (or already): the row leaves now. A failure above never gets here, so its row stays.
        linkedRows?.markLinked(userId)
        await (linkedRows ? linkedRows.refresh() : safeRefresh()) // the action revalidated nothing: repaint once, after the server answered
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'admin-users:link-employee')
        // The link may have landed with only the response lost: fixed sentence, one probed repaint inside the transition.
        const oldLoginNote = outcome.replaceLogin ? ' The employee profile shows whether the old login is off.' : ''
        const text = actionFailureText(e, maybeDoneText('Link', 'linked') + oldLoginNote)
        if (queue) {
          // Stay on this person. Nothing can be confirmed again until a fresh preview answers ("already linked" if it did land).
          if (isSignedOutRejection(e)) { setPreview({ status: 'error', text }); return }
          queue.onOwed()
          setNotice(text)
          recheck()
          return
        }
        report(text)
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        setBusy(false)
      }
    })
  }

  const ready = preview.status === 'ready' ? preview.data : null
  // A queue shows the mismatch before anything can be tapped: that person is left for an individual look.
  const stale = queueMode && ready?.outcome.kind === 'link' && (ready.submittedAt ?? null) !== submittedAt
  // The old login the preview offers to turn off, with its row under "Existing logins": without the row the admin could not see which one. Never in a queue.
  const offer = queueMode ? null : ready?.replaceLogin
  const offeredRow = offer ? ready?.details?.logins?.rows.find((l) => l.id === offer.accountId) : undefined
  const oldLogin = offer && offeredRow ? { ...offeredRow, usedRecently: offer.usedRecently } : null
  const turnOffOld = !!oldLogin && tickedOn === ready
  const linkable = ready && !stale && ready.outcome.kind === 'link'
    ? {
        employeeId: ready.employee.id,
        confirmation: {
          slot: ready.outcome.slot,
          newRoles: ready.outcome.newRoles,
          removedRoles: ready.outcome.removedRoles,
          movedFromIds: ready.outcome.movedFrom.map((m) => m.id),
          linksVersion: ready.linksVersion,
          sets: ready.outcome.linkDefaults,
          // an offered update always sends the two numbers the admin saw, with the tick as `replace`; not offered sends nothing and the link only fills blanks
          ...(ready.contactUpdate ? { contactOffer: { onFile: ready.contactUpdate.onFile, typed: ready.contactUpdate.typed, replace: updateContact } } : {}),
          ...(oldLogin && turnOffOld ? { replaceLogin: { accountId: oldLogin.id } } : {}),
        } satisfies LinkConfirmation,
      }
    : null
  const canLink = linkable !== null

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>
          Link this account?
          {queue ? <span className="ml-2 text-sm font-normal text-muted-foreground">{queue.position} of {queue.total}</span> : null}
        </AlertDialogTitle>
        <AlertDialogDescription>
          Confirm the identity below, and what the account will be able to do, before linking.
        </AlertDialogDescription>
      </AlertDialogHeader>

      {notice ? <p className="text-sm text-danger-fg" role="alert">{notice}</p> : null}

      {/* A refusal or changed details replace the preview, and "3 of 12" does not say whose account to look up in the list. */}
      {queue && (preview.status === 'error' || stale) ? (
        <p className="text-xs text-muted-foreground">
          <span className="break-all">{email ?? '—'}</span> · claimed code <span className="font-mono">{code}</span>
        </p>
      ) : null}

      {preview.status === 'loading' ? (
        <p className="text-sm text-gray-500" role="status">Checking what this link will do…</p>
      ) : preview.status === 'error' ? (
        <p className="text-sm text-red-700" role="alert">{preview.text}</p>
      ) : stale ? (
        <p className="text-sm text-danger-fg" role="alert">{DETAILS_CHANGED}</p>
      ) : (
        <PreviewDetails
          email={email} code={code} claimedCode={claimedCode} matchedByName={matchedByName} data={preview.data} warning={warning}
          updateContact={updateContact} onUpdateContact={setUpdateContact} disabled={isPending || busy} inQueue={queueMode}
          oldLogin={oldLogin} turnOffOld={turnOffOld} onTurnOffOld={(v) => setTickedOn(v ? preview.data : null)}
        />
      )}

      <AlertDialogFooter>
        <AlertDialogCancel className={TAP_MD} disabled={isPending || busy}>
          {queue ? 'Stop' : canLink ? 'Cancel' : 'Close'}
        </AlertDialogCancel>
        {queue && !alreadyLinked ? (
          // Off until this person is on screen: the second tap of a double tap must not skip someone nobody saw.
          <Button type="button" variant="outline" className={TAP_MD} disabled={preview.status === 'loading' || isPending || busy || settling} onClick={queue.onSkip}>Skip</Button>
        ) : null}
        {queue && alreadyLinked ? (
          <Button type="button" className={TAP_MD} disabled={settling} onClick={queue.onNext}>{queue.position === queue.total ? 'Finish' : 'Next'}</Button>
        ) : queue && preview.status === 'error' ? (
          <Button type="button" className={TAP_MD} disabled={settling} onClick={recheck}>Check again</Button>
        ) : linkable || (queue && preview.status === 'loading') ? (
          // A queue keeps the button in place, off until THIS person's preview has answered.
          <AlertDialogAction
            className={TAP_MD}
            disabled={!linkable || isPending || busy || settling}
            onClick={(e) => { e.preventDefault(); if (linkable) handleConfirm(linkable.employeeId, linkable.confirmation) }}
          >
            {isPending ? 'Linking…' : !queue ? 'Link account' : queue.position === queue.total ? 'Link and finish' : 'Link and next'}
          </AlertDialogAction>
        ) : null}
      </AlertDialogFooter>
    </>
  )
}

const COMPARE_TEXT: Record<NameComparison, string> = {
  same: 'matches',
  'same-first-last': 'first and last name match, middle name or suffix differs',
  differs: 'differs',
  unknown: 'not on record',
}

function CompareLine({ label, value, verdict, unknownText = COMPARE_TEXT.unknown }: { label: string; value: React.ReactNode; verdict: NameComparison; unknownText?: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-foreground break-words">
        {value}
        <span className={cn('block text-xs', verdict === 'differs' ? 'font-medium text-warning-fg' : 'text-muted-foreground')}>{verdict === 'unknown' ? unknownText : COMPARE_TEXT[verdict]}</span>
      </dd>
    </>
  )
}

// The employee's other logins. A failed read says so: it must never look like "no logins".
function ExistingLogins({ logins }: { logins: NonNullable<LinkPreview['details']>['logins'] }) {
  if (!logins) return <p className="text-xs text-warning-fg">Existing logins could not be loaded — close and open this again to check.</p>
  if (logins.rows.length === 0 && logins.missing === 0) return <p className="text-xs text-muted-foreground">No existing logins.</p>
  return (
    <div className="text-xs">
      <p className="font-medium text-foreground">Existing logins</p>
      <ul className="space-y-1">
        {logins.rows.map((l) => (
          <li key={l.id} className="break-words text-muted-foreground">
            <span className="text-foreground">{l.email ?? '(no email)'}</span>
            {' · '}{l.accountStatus ?? 'no status'}{' · '}
            {l.lastSeenAt ? <>last seen <PhtDate instant={l.lastSeenAt} month="short" /></> : 'last seen not recorded'}
          </li>
        ))}
        {logins.missing > 0 ? (
          <li className="text-muted-foreground">{logins.missing === 1 ? '1 login no longer exists' : `${logins.missing} logins no longer exist`}</li>
        ) : null}
      </ul>
    </div>
  )
}

function PreviewDetails({ email, code, claimedCode, matchedByName, data, warning, updateContact, onUpdateContact, oldLogin, turnOffOld, onTurnOffOld, disabled, inQueue }: {
  email: string | null; code: string; claimedCode?: string | null; matchedByName?: boolean; data: LinkPreview; warning?: string
  updateContact: boolean; onUpdateContact: (v: boolean) => void; disabled: boolean
  oldLogin: OldLogin | null; turnOffOld: boolean; onTurnOffOld: (v: boolean) => void
  /** A "Link one by one" queue: a profile link must not leave the page, and no old login is ever mentioned as replaceable. */
  inQueue: boolean
}) {
  const claim = (claimedCode ?? '').trim()
  const isClaim = claim !== '' && claim.toLowerCase() === code.toLowerCase()
  // A code the admin typed that is not the person's own claim (claimedCode omitted = the caller does not know it).
  const notTheirCode = !matchedByName && claimedCode !== undefined && !isClaim
  const { employee, selfReportedName, accountName, outcome, details, today } = data
  const name = employee.full_name ?? '(unnamed)'
  const profileHref = employeeProfileHref(employee.id)
  const target = inQueue ? { target: '_blank', rel: 'noopener' } : {}
  const profileLink = (
    <Link href={profileHref} {...target} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-700 hover:underline')}>{name}</Link>
  )

  if (outcome.kind === 'already_linked') {
    return (
      <p className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-800">
        This account is already linked to {profileLink}. Nothing to change.
      </p>
    )
  }
  if (outcome.kind === 'blocked_inactive') {
    return (
      <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
        {profileLink} is {outcome.status.replace(/_/g, ' ')} — reinstate the employee before linking.
      </p>
    )
  }

  const willGet = outcome.newRoles.filter((r) => !outcome.keptRoles.includes(r))
  const setsParts = [
    outcome.linkDefaults.position ? `position: ${outcome.linkDefaults.position}` : null,
    outcome.linkDefaults.employment_type ? `employment type: ${outcome.linkDefaults.employment_type.replace(/_/g, ' ')}` : null,
  ].filter((p): p is string => !!p)

  return (
    <div className="space-y-3 text-sm">
      {/* 1. What the sign-up typed against the employee record. */}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
        <dt className="text-muted-foreground">Account</dt>
        <dd className="font-medium text-foreground break-all">{email ?? '—'}</dd>
        <dt className="text-muted-foreground">Links to</dt>
        <dd>{profileLink}</dd>
        <CompareLine
          label={accountName ? 'Name on the account' : 'Signed up as'}
          value={accountName ?? <>{selfReportedName ?? '—'} <span className="text-xs text-muted-foreground">(self-reported)</span></>}
          verdict={details?.name ?? 'unknown'}
        />
        <CompareLine
          label={isClaim ? 'Claimed code' : 'Guard code'}
          value={<span className="font-mono">{code}</span>}
          verdict={!details?.guardCode || !claim ? 'unknown' : claim.toLowerCase() === details.guardCode.toLowerCase() ? 'same' : 'differs'}
          // The code is the employee's own, so "not on record" would read backwards: what is missing is a typed one.
          unknownText={claimedCode === undefined ? '' : 'no code typed at sign-up'}
        />
        {claim && !isClaim ? (
          <>
            <dt className="text-muted-foreground">Signed up with code</dt>
            <dd className="font-mono text-foreground">{claim}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">Contact number</dt>
        <dd className={details?.contact === 'differs' ? 'font-medium text-warning-fg' : 'text-foreground'}>{COMPARE_TEXT[details?.contact ?? 'unknown']}</dd>
      </dl>

      {/* 2. Warnings for this person. */}
      {notTheirCode ? (
        <p className="text-xs font-medium text-warning-fg">
          This is not the code this person typed at sign-up{claim ? '' : ' — they typed none'}.
        </p>
      ) : null}
      {turnOffOld ? (
        <p className="text-xs text-muted-foreground">Becomes their login, and the old one is turned off.</p>
      ) : outcome.slot === 'additional' ? (
        <p className="text-xs text-muted-foreground">Becomes a second login for this employee.</p>
      ) : null}
      {outcome.movedFrom.length > 0 ? (
        <p className="text-xs font-medium text-warning-fg">
          Also removes it from {outcome.movedFrom.map((m) => m.fullName ?? '(unnamed)').join(', ')} — a login belongs to one employee.
        </p>
      ) : null}
      {warning ? <p className="text-xs font-medium text-info-fg">{warning}</p> : null}
      {data.contactUpdate ? (
        <ContactUpdateOption update={data.contactUpdate} checked={updateContact} onChange={onUpdateContact} disabled={disabled} />
      ) : null}

      {/* 3. Who the employee is now, and 4. the logins they already have. */}
      {details ? (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
            <dt className="text-muted-foreground">Status</dt>
            <dd className="text-foreground">{details.status ? employeeStatusText(details.status) : '—'}</dd>
            <dt className="text-muted-foreground">Detachment</dt>
            <dd className="text-foreground break-words">{details.detachmentName ?? '—'}</dd>
            {isPermanentOutStatus(details.status) ? null : (
              <>
                <dt className="text-muted-foreground">Tenure</dt>
                <dd className="text-foreground">{tenureText(details.startDate, today)}</dd>
              </>
            )}
          </dl>
          <ExistingLogins logins={details.logins} />
          {oldLogin ? (
            <OldLoginOption login={oldLogin} checked={turnOffOld} onChange={onTurnOffOld} disabled={disabled} />
          ) : data.replaceOffReason && !inQueue ? (
            <p className="text-xs text-muted-foreground">{data.replaceOffReason}</p>
          ) : null}
        </>
      ) : null}

      {/* 5. What the account gets. */}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
        <dt className="text-muted-foreground">Will get</dt>
        <dd className="font-medium text-foreground">
          {willGet.length > 0
            ? willGet.map((r) => getRoleLabel(r)).join(' + ')
            : <span className="font-normal">No guard role — head-office access is granted in Admin Classifications</span>}
        </dd>
        {outcome.removedRoles.length > 0 ? (
          <>
            <dt className="text-muted-foreground">Removes</dt>
            <dd className="text-danger-fg">{labels(outcome.removedRoles)}</dd>
          </>
        ) : null}
        {outcome.keptRoles.length > 0 ? (
          <>
            <dt className="text-muted-foreground">Keeps</dt>
            <dd className="text-foreground">{labels(outcome.keptRoles)}</dd>
          </>
        ) : null}
      </dl>

      {setsParts.length > 0 ? (
        <p className="text-xs text-muted-foreground">Also sets {setsParts.join(', ')}</p>
      ) : null}

      <p className="text-xs text-muted-foreground">
        Need a different role? Use <span className="font-medium">Change role</span> on the{' '}
        {/* tap-ok: inline link inside a sentence; the same destination is the full-size name link in the table above */}
        <Link href={profileHref} {...target} className="text-blue-700 hover:underline">employee profile</Link> first.
      </p>

      <p className="rounded-md border bg-muted px-3 py-2 text-xs text-muted-foreground">
        {accountName ? 'Not verified' : 'Self-reported'} — confirm this is the same person before linking.
      </p>
    </div>
  )
}

type OldLogin = { id: string; email: string | null; lastSeenAt: string | null; usedRecently: boolean }

// Offered only for the one other login that is on (the server decides, never this component).
function OldLoginOption({ login, checked, onChange, disabled }: { login: OldLogin; checked: boolean; onChange: (v: boolean) => void; disabled: boolean }) {
  return (
    <div className="space-y-1.5">
      <label className={cn(TAP_MD, 'flex items-start gap-3 rounded-md border bg-background px-3 py-2 cursor-pointer')}>
        {/* tap-ok: wrapping <label> above carries TAP_MD — a native checkbox is a replaced element and generates no ::before for a slop */}
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          disabled={disabled}
          className="mt-0.5 size-4 rounded accent-primary"
        />
        <span className="min-w-0 text-sm">
          <span className="font-medium text-foreground">Turn off this old login</span>
          <span className="block break-words text-xs text-muted-foreground">
            {login.email ?? '(no email)'} · {login.lastSeenAt ? <>last seen <PhtDate instant={login.lastSeenAt} month="short" /></> : 'last seen: not recorded'}
          </span>
          {login.usedRecently ? <span className="block text-xs font-medium text-warning-fg">used in the last 7 days</span> : null}
        </span>
      </label>
      {checked ? (
        <p className="text-xs font-medium text-warning-fg">
          Before you turn it off: reports saved on their phone but not sent yet can only be sent from the old login. Their own list of past reports
          starts empty on the new login; the reports themselves stay on record.
        </p>
      ) : null}
    </div>
  )
}

// Offered only when the number the account typed differs from the one on the employee's record (the server decides, never this component).
function ContactUpdateOption({ update, checked, onChange, disabled }: { update: ContactUpdate; checked: boolean; onChange: (v: boolean) => void; disabled: boolean }) {
  return (
    <label className={cn(TAP_MD, 'flex items-start gap-3 rounded-md border bg-background px-3 py-2 cursor-pointer')}>
      {/* tap-ok: wrapping <label> above carries TAP_MD — a native checkbox is a replaced element and generates no ::before for a slop */}
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        className="mt-0.5 size-4 rounded accent-primary"
      />
      <span className="text-sm">
        <span className="font-medium text-foreground">Update contact number {update.onFile} → {update.typed}</span>
        <span className="block text-xs text-muted-foreground">The old number stays in the employee&apos;s edit history.</span>
      </span>
    </label>
  )
}
