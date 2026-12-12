// components/doc201/LicenceOffDutyBanner.tsx
//
// The "Expired — should be off duty" banner (spec 5.7) on the HR employee profile and the supervisor's guard view: an on-duty guard whose
// security licence has lapsed. Display only. It STAYS while a renewal is in review (the guard cannot continue duty until HR approves) and
// then adds the waiting note. `today` is the server's PHT day, passed down; this component never reads the clock. No hooks, so a server
// page and a client profile can both render it.
import { shouldBeOffDuty } from '@/lib/doc201/licence-duty'
import { LICENCE_IN_REVIEW_NOTE, LICENCE_OFF_DUTY_MARKER } from '@/lib/doc201/licence-export'
import { PhtDate } from '@/components/datetime/PhtDate'

export default function LicenceOffDutyBanner({
  status, licenceExpiryDate, today, renewalInReview,
}: {
  status: string | null | undefined
  licenceExpiryDate: string | null | undefined
  today: string
  renewalInReview: boolean
}) {
  if (!licenceExpiryDate || !shouldBeOffDuty({ status: status ?? '', licenceExpiryDate, today })) return null
  return (
    <div role="status" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800">
      <span className="font-semibold">{LICENCE_OFF_DUTY_MARKER}</span>
      <span> — security licence expired <PhtDate ymd={licenceExpiryDate} />.</span>
      {renewalInReview && <span className="mt-0.5 block text-xs text-red-700">{LICENCE_IN_REVIEW_NOTE}</span>}
    </div>
  )
}
