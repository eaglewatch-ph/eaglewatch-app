// components/reports/AccountNotLinkedNotice.tsx
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Shown when a signed-in account isn't linked to any guard/SA employee row.
 *  Turns the report-submit dead-end into the existing self-serve flow. */
export function AccountNotLinkedNotice({ message }: { message?: string }) {
  return (
    <div className="rounded-md bg-red-50 border border-red-200 p-4 text-sm text-red-700">
      <p>{message ?? 'No employee record is linked to your account.'}</p>
      <Link
        href="/profile-setup"
        className={cn(TAP_MD, 'mt-2 inline-flex items-center font-medium text-red-800 underline underline-offset-2 hover:text-red-900')}
      >
        Link my account →
      </Link>
    </div>
  )
}
