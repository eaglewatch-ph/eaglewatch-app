'use client'

import { useRef, useState, type MouseEvent } from 'react'
import Link from 'next/link'
import { Search } from 'lucide-react'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { employeeStatusText } from '@/lib/employees'
import { employeeStatusPill } from '@/lib/employee-status-pill'
import LinkAccountConfirmDialog, { employeeProfileHref } from './LinkAccountConfirmDialog'
import { compareCodes, compareNames, comparePhones, type CodeComparison, type NameComparison, type NameParts } from './match-compare'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** The employee a claimed guard code resolves to; `status` lets an offboarded match show "reinstate first" instead of a Link button. */
export type LinkMatch = {
  id: string
  full_name: string
  status?: string | null
  detachment_name?: string | null
  /** The employee's own code (the typed one may differ in case). */
  guard_code?: string | null
  contact_number?: string | null
  /** Another employee has this guard code too: the page shows one of them, and "Link one by one" leaves the account out. */
  code_shared?: boolean
  /** Distinct logins already attached to this employee (employees.user_id + linked_user_ids). */
  linked_login_count?: number
  /** Office-staff hint only: how many OTHER employees have a similar name (same first given name, matching surname). */
  namesake_count?: number
  first_name?: string | null
  middle_name?: string | null
  last_name?: string | null
  suffix?: string | null
  employee_type?: string | null
  /** Ready to show ("2y 3m, started …"), worked out on the server; absent for someone who has left. */
  tenure?: string
}

interface InlineLinkMatchProps {
  userId: string
  email: string | null
  guardCode: string | null
  /** The name this account typed at sign-up (first + last); shown in the "Possible match" panel. */
  typedName: string
  /** The same name as separate fields, when the person typed it on the sign-up form. */
  typedNameParts?: NameParts
  /** The contact number this account typed at sign-up. */
  typedContact: string | null
  /** The account's profile_form_submitted_at as this page showed it. */
  submittedAt: string | null
  match: LinkMatch
  /** 'name': a Pending-profile suggestion found by comparing the account's name with employee names, not by a guard code (the account typed none).
   *  `typedName` is then the name on the account, and Link uses the employee's own code. Default 'guard_code'. */
  matchedBy?: 'guard_code' | 'name'
  /** Passed to the confirmation: super admins get "Grant admin access" after a head-office link. */
  isSuperAdmin?: boolean
  /** The viewer can open the HR employee profile: only then does the link toast offer "Open employee" (the destination redirects anyone else to the dashboard). */
  canOpenEmployees?: boolean
}

function StatusPill({ status }: { status?: string | null }) {
  const pill = employeeStatusPill(status)
  if (!pill || !status) return null
  return (
    <span className={cn('inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] font-medium', pill.className)}>
      {employeeStatusText(status)}
    </span>
  )
}

// Line 2 of the cell: the suggested employee's status pill and detachment (they describe the match, not the login).
// Either part may be missing; the separator only shows between two parts.
function MatchDetails({ status, detachment }: { status?: string | null; detachment?: string | null }) {
  const pill = employeeStatusPill(status)
  if (!pill && !detachment) return null
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-gray-500">
      <StatusPill status={status} />
      {pill && detachment && <span aria-hidden>·</span>}
      {detachment && <span>{detachment}</span>}
    </span>
  )
}

// Only a plain primary click opens the panel; Ctrl/Cmd/Shift/Alt-click keep the browser's "open the profile in a new tab/window".
function isPlainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey
}

function Verdict({ result }: { result: CodeComparison | NameComparison }) {
  if (result === 'same-first-last') return <span className="text-muted-foreground">first and last name match, middle name or suffix differs</span>
  if (result === 'same') return <span className="text-green-700">✓<span className="sr-only"> matches</span></span>
  if (result === 'same-other-case') return <span className="font-medium text-amber-700">same code, different case</span>
  if (result === 'differs') return <span className="font-medium text-amber-700">differs</span>
  return null
}

function CompareRow({ label, typed, record, result }: { label: string; typed: string | null; record: string | null; result: CodeComparison | NameComparison }) {
  return (
    <tr className="align-top">
      <th scope="row" className="py-1.5 pr-2 text-left text-xs font-medium text-gray-500">{label}</th>
      <td className="py-1.5 pr-2 break-words">{typed || '—'}</td>
      <td className="py-1.5 break-words">
        <div>{record || '—'}</div>
        <div className="text-xs"><Verdict result={result} /></div>
      </td>
    </tr>
  )
}

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <tr className="align-top">
      <th scope="row" className="py-1.5 pr-2 text-left text-xs font-medium text-gray-500">{label}</th>
      <td colSpan={2} className="py-1.5">{children}</td>
    </tr>
  )
}

// The employee's own code and number under the name, each with a ✓ / ≠ against what the sign-up typed (same colours as the panel's Verdict).
// 'unknown' (a side is blank) gets no mark; a name match has no typed code or number, so `compared` is false and nothing is marked.
function Mark({ result }: { result: CodeComparison }) {
  if (result === 'same' || result === 'same-other-case') {
    return <span className="text-green-700" title="Matches what they typed">✓<span className="sr-only"> matches what they typed</span></span>
  }
  if (result === 'differs') {
    return <span className="font-medium text-amber-700" title="Differs from what they typed">≠<span className="sr-only"> differs from what they typed</span></span>
  }
  return null
}

function MatchIdentity({ match, typedCode, typedContact, compared }: { match: LinkMatch; typedCode: string; typedContact: string | null; compared: boolean }) {
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-0.5">
        <span className="font-mono">{match.guard_code?.trim() || '—'}</span>
        {compared && <Mark result={compareCodes(typedCode, match.guard_code)} />}
      </span>
      <span aria-hidden>|</span>
      <span className="inline-flex items-center gap-0.5">
        <span>{match.contact_number?.trim() || '—'}</span>
        {compared && <Mark result={comparePhones(typedContact, match.contact_number)} />}
      </span>
    </span>
  )
}

function loginsText(count: number | undefined): string {
  if (!count) return 'None'
  return count === 1 ? '1 login already linked' : `${count} logins already linked`
}

// Inline "link to suggested match" affordance shown on the Unlinked accounts
// table. The name opens a side panel comparing what the sign-up typed with the
// employee record (a plain click; a modified click still opens the full profile
// in a new tab) AND a one-click Link button opens the shared
// confirmation (LinkAccountConfirmDialog) — linking an account to the wrong
// employee is an impersonation risk, and linking also decides the account's
// roles, so the admin sees both before confirming.
export default function InlineLinkMatch({ userId, email, guardCode, typedName, typedNameParts, typedContact, submittedAt, match, matchedBy = 'guard_code', isSuperAdmin, canOpenEmployees = false }: InlineLinkMatchProps) {
  const [open, setOpen] = useState(false)
  const [panelOpen, setPanelOpen] = useState(false)
  // The panel has no trigger of its own, so closing it would drop focus to the page: hand it back to the name link
  // (as AllowanceMathDrawer does), except when the panel's Link button hands over to the confirmation dialog.
  const nameRef = useRef<HTMLAnchorElement>(null)
  const handedToDialog = useRef(false)
  const byName = matchedBy === 'name'
  // A name match has no typed code: the link resolves the employee through their own code (the action still pins the employee the admin saw).
  const code = (byName ? (match.guard_code ?? '') : (guardCode ?? '')).trim()
  const profileHref = employeeProfileHref(match.id)
  const offboarded = isPermanentOutStatus(match.status)

  const openPanel = (e: MouseEvent) => {
    if (!isPlainClick(e)) return
    e.preventDefault()
    setPanelOpen(true)
  }

  const panel = (
    <Sheet open={panelOpen} onOpenChange={setPanelOpen}>
      <SheetContent
        side="right"
        className="sm:max-w-md w-full overflow-y-auto"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          if (handedToDialog.current) { handedToDialog.current = false; return }
          nameRef.current?.focus()
        }}
      >
        <SheetHeader>
          <SheetTitle>Possible match</SheetTitle>
          <SheetDescription>
            {byName
              ? <>Matched by NAME, not by guard code: {email ?? 'this account'} has not filled in the sign-up form. This compares the name on the account (not typed on the sign-up form) with the employees who have no login yet: this is the only one of them with that name. Employees who already have a login are not checked. Check it is the same person before linking.</>
              : <>What {email ?? 'this account'} typed at sign-up, next to the employee record with the same guard code.</>}
          </SheetDescription>
        </SheetHeader>
        <div className="px-4 text-sm text-gray-800">
          <table className="w-full table-fixed">
            <thead>
              <tr className="text-left text-xs font-semibold uppercase tracking-wider text-gray-500">
                <th scope="col" className="w-20 pb-1"><span className="sr-only">Detail</span></th>
                <th scope="col" className="pb-1 pr-2">{byName ? 'Name on the account' : 'They typed'}</th>
                <th scope="col" className="pb-1">Employee record</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              <CompareRow label="Name" typed={typedName} record={match.full_name} result={compareNames(typedNameParts ?? typedName, match)} />
              {byName
                ? <CompareRow label="Guard code" typed={null} record={match.guard_code ?? null} result="unknown" />
                : <CompareRow label="Guard code" typed={code || null} record={match.guard_code ?? null} result={compareCodes(code, match.guard_code)} />}
              <CompareRow label="Contact number" typed={typedContact} record={match.contact_number ?? null} result={comparePhones(typedContact, match.contact_number)} />
              <InfoRow label="Status">{match.status ? <StatusPill status={match.status} /> : '—'}</InfoRow>
              <InfoRow label="Detachment">{match.detachment_name || '—'}</InfoRow>
              {match.tenure ? <InfoRow label="Tenure">{match.tenure}</InfoRow> : null}
              <InfoRow label="Linked login">{loginsText(match.linked_login_count)}</InfoRow>
            </tbody>
          </table>
        </div>
        <SheetFooter>
          {offboarded ? (
            <span className="text-xs font-medium text-red-700">Offboarded — reinstate first</span>
          ) : code ? (
            <button
              type="button"
              onClick={() => { handedToDialog.current = true; setPanelOpen(false); setOpen(true) }}
              className={cn(TAP_MD, 'rounded-md border border-amber-300 px-3 py-1.5 text-sm text-amber-700 hover:bg-amber-50')}
            >
              Link
            </button>
          ) : null}
          <a
            href={profileHref}
            target="_blank"
            rel="noopener"
            className={cn(TAP_MD, 'inline-flex items-center justify-center rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50')}
          >
            Open full profile ↗
          </a>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )

  // An offboarded employee cannot be linked (the action refuses): say so here instead of offering a button that only fails.
  if (offboarded) {
    return (
      <span className="flex flex-col items-start">
        <span className="inline-flex flex-wrap items-center gap-2">
          <Link ref={nameRef} href={profileHref} onClick={openPanel} className={cn(TAP_MD, 'inline-flex items-center gap-1 text-gray-600 hover:underline')}>
            <span className="font-medium">{match.full_name}</span>
          </Link>
          <Link href={profileHref} className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-red-700 hover:underline')}>
            Offboarded — reinstate first
          </Link>
        </span>
        <MatchIdentity match={match} typedCode={code} typedContact={typedContact} compared={!byName} />
        <MatchDetails status={match.status} detachment={match.detachment_name} />
        {panel}
      </span>
    )
  }

  return (
    <span className="flex flex-col items-start">
    <span className="inline-flex flex-wrap items-center gap-2">
      <Link
        ref={nameRef}
        href={profileHref}
        onClick={openPanel}
        className={cn(TAP_MD, 'inline-flex items-center gap-1 text-amber-700 hover:text-amber-900 hover:underline')}
        title={byName
          ? `Possible match by NAME (not by guard code) — the name on the account fits ${match.full_name}'s record. Compare, then link. Ctrl/Cmd-click opens the full profile.`
          : `Possible match by guard code — compare with ${match.full_name}'s record, then link. Ctrl/Cmd-click opens the full profile.`}
      >
        <Search className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="font-medium">{match.full_name}</span>
        <span className="text-amber-600">{byName ? '(suggested by name)' : '(suggested)'}</span>
      </Link>

      {code ? (
        <>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className={cn(TAP_MD, 'text-xs border border-amber-300 text-amber-700 rounded-md px-2 py-0.5 hover:bg-amber-50')}
          >
            Link
          </button>
          <LinkAccountConfirmDialog
            open={open}
            onOpenChange={setOpen}
            userId={userId}
            email={email}
            code={code}
            claimedCode={byName ? null : code}
            expectedEmployeeId={match.id}
            matchedByName={byName}
            warning={byName ? `Matched by name only: this account has not typed a guard code, and the code shown is the employee's own. The name on the account is "${typedName}". Check it is the same person.` : undefined}
            submittedAt={submittedAt}
            isSuperAdmin={isSuperAdmin}
            showOpenEmployee={canOpenEmployees}
          />
        </>
      ) : null}
    </span>
    <MatchIdentity match={match} typedCode={code} typedContact={typedContact} compared={!byName} />
    <MatchDetails status={match.status} detachment={match.detachment_name} />
    {panel}
    </span>
  )
}
