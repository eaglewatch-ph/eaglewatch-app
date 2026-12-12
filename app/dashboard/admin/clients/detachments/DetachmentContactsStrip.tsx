'use client'

import { useState } from 'react'
import Link from 'next/link'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PhoneNumber } from '@/components/PhoneNumber'
import type { DetachmentPanelData } from './panel-data'

type Contacts = DetachmentPanelData['contacts']

// Quick view of who to call at a site: the Detachment Commander(s), the site
// phone and — collapsed by default — everyone else assigned to it. Shared by
// the masterlist's expanded row and the Command Drawer. Each number is
// tap-to-call with a copy button (PhoneNumber); a blank slot links to the
// profile tab where it is filled in. A read that FAILED says so (with a
// retry) instead of claiming the value is missing, which would prompt a
// needless re-entry.

function RetryLink({ label, onRetry }: { label: string; onRetry: () => void }) {
  return (
    <span className="text-amber-700">
      {label} ·{' '}
      <button type="button" onClick={onRetry} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>Retry</button>
    </span>
  )
}

function PersonName({ id, name, canOpenProfile }: { id: string; name: string; canOpenProfile: boolean }) {
  return canOpenProfile ? (
    <Link href={`/dashboard/admin/human-resources/employees/${id}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-gray-800 hover:underline')}>
      {name}
    </Link>
  ) : (
    <span className="font-medium text-gray-800">{name}</span>
  )
}

function ContactNumber({ contact, numbersFailed, onRetry }: { contact: string | null; numbersFailed: boolean; onRetry: () => void }) {
  if (contact) return <PhoneNumber value={contact} />
  if (numbersFailed) return <RetryLink label="Number couldn't load" onRetry={onRetry} />
  return <span className="text-gray-400">No number on file</span>
}

// Which people's numbers the server actually tried to read for this viewer
// (mirrors contactLookupIds): the DC always, everyone else only with
// human-resources view. Only those can show "couldn't load" when the lookup
// failed — for the rest, no number was ever going to be shown.
export function numberLookedUp(contacts: Contacts, personId: string): boolean {
  return contacts.commanders.some((c) => c.id === personId)
    || (contacts.otherNumbersVisible && contacts.others.some((o) => o.id === personId))
}

// The compact number under a name in the Command Drawer's Supervisors list.
// Renders nothing when there is simply no number to show, but reports a
// failed lookup (with a retry) so an outage never looks like missing data.
export function SupervisorListNumber({ contacts, personId, onRetry }: {
  contacts: Contacts
  personId: string
  onRetry: () => void
}) {
  const person = [...contacts.commanders, ...contacts.others].find((p) => p.id === personId)
  if (person?.contact) return <PhoneNumber value={person.contact} compact className="text-xs" />
  if (contacts.numbersFailed && numberLookedUp(contacts, personId)) {
    return <span className="block text-xs"><RetryLink label="Number couldn't load" onRetry={onRetry} /></span>
  }
  return null
}

export function ContactsStrip({ id, contacts, onRetry, showOthers = true }: {
  id: string
  contacts: Contacts
  onRetry: () => void
  /** False where the host already lists the other supervisors (the Command
   *  Drawer's Supervisors section) — the strip then shows only the DC + phone. */
  showOthers?: boolean
}) {
  const [othersOpen, setOthersOpen] = useState(false)
  const profileHref = `/dashboard/admin/clients/detachments/${id}`
  const others = showOthers && !contacts.supervisorsFailed ? contacts.others : []
  const label = 'text-[10px] uppercase tracking-wide text-gray-400 font-semibold mb-1'

  return (
    <div data-testid="detachment-contacts" className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-lg border border-gray-200 bg-white p-3">
      <div className="min-w-0">
        <p className={label}>Detachment commander{contacts.commanders.length > 1 ? 's' : ''}</p>
        {contacts.supervisorsFailed ? (
          <p className="text-sm"><RetryLink label="Couldn't load" onRetry={onRetry} /></p>
        ) : contacts.commanders.length === 0 ? (
          <p className="text-sm text-gray-500">
            None assigned ·{' '}
            <Link href={`${profileHref}?tab=supervisors`} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>Assign →</Link>
          </p>
        ) : (
          <ul className="space-y-0.5">
            {contacts.commanders.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-x-2 text-sm">
                <PersonName id={c.id} name={c.name} canOpenProfile={contacts.canOpenProfile} />
                <ContactNumber contact={c.contact} numbersFailed={contacts.numbersFailed} onRetry={onRetry} />
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="min-w-0">
        <p className={label}>Detachment phone</p>
        {contacts.phoneFailed ? (
          <p className="text-sm"><RetryLink label="Couldn't load" onRetry={onRetry} /></p>
        ) : contacts.detachmentPhone ? (
          <PhoneNumber value={contacts.detachmentPhone} className="text-sm" />
        ) : (
          <p className="text-sm text-gray-500">
            Not on file ·{' '}
            <Link href={`${profileHref}?tab=basic`} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>Add →</Link>
          </p>
        )}
      </div>

      {others.length > 0 && (
        <div className="sm:col-span-2 border-t border-gray-100 pt-2">
          <button
            type="button"
            onClick={() => setOthersOpen((v) => !v)}
            aria-expanded={othersOpen}
            aria-controls={`det-other-sups-${id}`}
            className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs font-medium text-gray-600 hover:text-gray-900')}
          >
            Other supervisors ({others.length})
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', othersOpen && 'rotate-180')} aria-hidden="true" />
          </button>
          {othersOpen && (
            <ul id={`det-other-sups-${id}`} className="mt-1 space-y-0.5">
              {others.map((o) => (
                <li key={`${o.id}|${o.position}`} className="flex flex-wrap items-center gap-x-2 text-sm">
                  <span className="text-[11px] text-gray-500 w-full sm:w-52 sm:shrink-0">
                    {o.position}{o.shift ? ` · ${o.shift}` : ''}
                  </span>
                  <PersonName id={o.id} name={o.name} canOpenProfile={contacts.canOpenProfile} />
                  {/* Numbers withheld from viewers without HR access — show
                      nothing rather than a misleading "No number on file". */}
                  {contacts.otherNumbersVisible && (
                    <ContactNumber contact={o.contact} numbersFailed={contacts.numbersFailed} onRetry={onRetry} />
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
