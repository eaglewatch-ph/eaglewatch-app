// The "SA roster could not be read" notice. The Security Assistant roster is read from `detachment_supervisors`; a failed
// read is unknown, never "no Security Assistant record found" (that tells the SA their account is not linked) and never an
// empty roll-up. Server component, plain markup, no props.

export default function SaAssignmentsUnavailable() {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
      <strong>Couldn&apos;t load your SA assignments</strong> — reload the page.
    </div>
  )
}
