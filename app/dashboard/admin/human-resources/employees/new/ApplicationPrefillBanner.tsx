import Link from 'next/link'

/**
 * PR6d-1 (spec §5.2): shown atop EmployeeForm when ?from_application is present.
 * Informational only (no form controls) → safe to render outside the form.
 * Surfaces license_no + experience (not create-form fields) and a SOFT dupe
 * warning linking to a possible existing employee (read-only, invariant #16).
 */
export default function ApplicationPrefillBanner({
  licenseNo,
  experience,
  dupe,
  dupeRehired,
}: {
  licenseNo: string | null
  experience: string | null
  dupe: { id: string; full_name: string } | null
  dupeRehired: boolean
}) {
  return (
    <div className="mb-4 space-y-2">
      <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm">
        <p className="font-medium text-blue-900">Adding a hired website applicant</p>
        <p className="mt-1 text-blue-800">Name, mobile, and position are prefilled below — review before saving.</p>
        {(licenseNo || experience) && (
          <dl className="mt-2 space-y-1 text-blue-800">
            {licenseNo && <div><dt className="inline font-medium">License No.: </dt><dd className="inline">{licenseNo}</dd></div>}
            {experience && (
              <div>
                <dt className="font-medium">Experience (will be imported to Work Experience):</dt>
                <dd className="whitespace-pre-wrap">{experience}</dd>
              </div>
            )}
          </dl>
        )}
      </div>
      {dupe && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          Possible existing employee:{' '}
          {/* tap-ok: inline prose link mid-sentence — 44px would break this paragraph */}
          <Link href={`/dashboard/admin/human-resources/employees/${dupe.id}`} className="font-semibold underline">
            {dupe.full_name}
          </Link>{' '}
          — confirm this is a different person before creating.
          {dupeRehired && (
            <span className="block mt-1 font-semibold">
              ⚠ This existing record&apos;s prior stint ended in permanent AWOL — review the AWOL history before rehiring.
            </span>
          )}
        </div>
      )}
    </div>
  )
}
