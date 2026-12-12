// app/dashboard/reports/guard/arrival/page.tsx
//
// Guard-portal "Confirm Arrival" surface (Arrival Sound-off, verified self-file).
// A logged-in guard sees their OWN open arrival obligation(s) and confirms
// arrival with GPS (verified) + an optional photo — the genuine upgrade over a
// fakeable text. Confirmed obligations are shown as done (with the status pill).
//
// SCOPE: getArrivalObligations({ guardId }) enforces guard + enabled-detachment
// scope server-side; the page never widens it. recordDeploymentSoundoff
// re-authorizes (guard-self check) on write, so a forged movementId from
// another guard is rejected there too.
//
// RSC boundary: this server component passes ONLY plain data to the client
// ConfirmArrivalForm; the form imports the recordDeploymentSoundoff action
// directly. No functions cross the boundary.

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { findEmployeeIdForUser, getAuthUser } from '@/lib/auth'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { getArrivalObligations, type ArrivalObligationRow } from '@/lib/deployment-soundoff/read'
import ArrivalStatusPill from '@/components/arrival-soundoff/ArrivalStatusPill'
import ConfirmArrivalForm from './ConfirmArrivalForm'

export const metadata = { title: 'Confirm Arrival' }


export const dynamic = 'force-dynamic'

function shiftLabel(shift: ArrivalObligationRow['shift']): string {
  if (shift === 'DS') return 'Day Shift'
  if (shift === 'NS') return 'Night Shift'
  return 'Shift not set'
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center">
      <p className="text-sm font-medium text-gray-700">{title}</p>
      <p className="mt-1 text-sm text-gray-400">{body}</p>
    </div>
  )
}

export default async function GuardArrivalPage() {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // 1. Kill-switch — feature off → no entry point, friendly empty state.
  if (!isArrivalSoundoffGloballyEnabled()) {
    return (
      <div className="p-6 max-w-md">
        <h1 className="text-xl font-bold text-gray-900 mb-1">Confirm Arrival</h1>
        <p className="text-sm text-gray-500 mb-6">Confirm you reported to your assigned post.</p>
        <EmptyState
          title="Arrival confirmation is not enabled"
          body="This feature isn't turned on for your account yet."
        />
      </div>
    )
  }

  // 2. Resolve the logged-in user's employee id (primary or linked).
  // findEmployeeIdForUser is fine with the session client (RLS-self read).
  const employeeId = await findEmployeeIdForUser(supabase, user.id)
  if (!employeeId) {
    return (
      <div className="p-6 max-w-md">
        <h1 className="text-xl font-bold text-gray-900 mb-1">Confirm Arrival</h1>
        <p className="text-sm text-gray-500 mb-6">Confirm you reported to your assigned post.</p>
        <EmptyState
          title="No guard profile found"
          body="We couldn't match your account to a guard record. Contact your administrator."
        />
      </div>
    )
  }

  // 3. Load THIS guard's obligations (reader enforces guard + enabled scope).
  const { rows } = await getArrivalObligations({ guardId: employeeId })

  const open = rows.filter((r) => r.status.state === 'pending' || r.status.state === 'overdue')
  const confirmed = rows.filter((r) => r.status.state === 'confirmed')

  return (
    <div className="p-6 max-w-md space-y-6">
      <div>
        <h1 className="text-xl font-bold text-gray-900 mb-1">Confirm Arrival</h1>
        <p className="text-sm text-gray-500">
          Confirm you reported to your assigned post. Capturing your location makes
          this a verified arrival.
        </p>
      </div>

      {rows.length === 0 && (
        <EmptyState
          title="No arrivals to confirm"
          body="You have no active assignment orders that need an arrival confirmation."
        />
      )}

      {/* Open obligations — prominent, each with a Confirm Arrival form. */}
      {open.length > 0 && (
        <section className="space-y-4">
          <h2 className="text-sm font-semibold text-gray-700">
            To confirm ({open.length})
          </h2>
          {open.map((r) => (
            <div
              key={r.movementId}
              className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-gray-900 truncate">
                    {r.detachmentName ?? 'Detachment'}
                  </p>
                  <p className="text-xs text-gray-500">
                    {shiftLabel(r.shift)} · {r.effectiveDate}
                  </p>
                </div>
                <ArrivalStatusPill status={r.status} />
              </div>
              <ConfirmArrivalForm
                movementId={r.movementId}
                detachmentName={r.detachmentName}
                shiftLabel={shiftLabel(r.shift)}
                effectiveDate={r.effectiveDate}
                deadlineIso={r.status.deadline}
                userId={user.id}
              />
            </div>
          ))}
        </section>
      )}

      {/* Confirmed obligations — shown as done. */}
      {confirmed.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-gray-700">
            Recently confirmed ({confirmed.length})
          </h2>
          {confirmed.map((r) => (
            <div
              key={r.movementId}
              className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 flex items-start justify-between gap-2"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-gray-800 truncate">
                  {r.detachmentName ?? 'Detachment'}
                </p>
                <p className="text-xs text-gray-500">
                  {shiftLabel(r.shift)} · {r.effectiveDate}
                </p>
              </div>
              <ArrivalStatusPill status={r.status} />
            </div>
          ))}
        </section>
      )}
    </div>
  )
}
