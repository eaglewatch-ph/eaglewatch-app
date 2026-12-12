/**
 * Shown on the compose surfaces when the known-bounced lookup errored: an empty
 * warning list would otherwise read as "nothing has bounced". Advisory only —
 * it never blocks a send.
 */
export default function BounceCheckFailedNote() {
  return (
    <p role="status" className="text-xs text-gray-500">
      Couldn&apos;t check for bounced addresses — you can still send.
    </p>
  )
}
