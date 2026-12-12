'use client'

import { createClientForInquiry } from '../actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/**
 * PR6d-1 (spec §5.1): shown atop DetachmentForm when ?from_inquiry is present.
 * Rendered OUTSIDE DetachmentForm's <form> so its "Create client" submit (its own
 * redirecting action) does not nest inside the detachment form.
 */
export default function InquiryConversionBanner({
  inquiryId,
  company,
  matchedClientName,
  hasClient,
  clientError,
}: {
  inquiryId: string
  company: string
  matchedClientName: string | null
  hasClient: boolean
  clientError?: boolean
}) {
  return (
    <div className="mb-4 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm">
      <p className="font-medium text-blue-900">Converting a won website inquiry</p>
      {clientError && (
        <p className="mt-1 rounded bg-red-50 px-2 py-1 text-red-700">
          Couldn&apos;t create the client — try again, or pick one in the Client field below.
        </p>
      )}
      {hasClient ? (
        <p className="mt-1 text-blue-800">
          {matchedClientName
            ? <><span>Matched existing client </span><span className="font-semibold">{matchedClientName}</span><span> — preselected below.</span></>
            : <>Client preselected below.</>}
        </p>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-blue-800">No existing client matches <span className="font-semibold">&quot;{company}&quot;</span>.</span>
          <form action={createClientForInquiry.bind(null, company, inquiryId)}>
            <button
              type="submit"
              className={cn(TAP_MD, 'rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700')}
            >
              Create client &quot;{company}&quot;
            </button>
          </form>
          <span className="text-blue-700">— or pick one in the Client field below.</span>
        </div>
      )}
    </div>
  )
}
