// "Not in the app yet" hint for a label-only (TBD) SA. A TBD label has no employee row, so it cannot be applied; the fix
// is to create the employee on the existing HR page and then pick them on the row (decision 9: we never create employees
// here). The link opens that page in a new tab so an open proposal, import dialog or reassign card is not lost. It is
// rendered only when the viewer may use the create form (`canCreate`, decided on the server); everyone else gets the same
// words without a link.
import { CREATE_EMPLOYEE_HREF } from '@/lib/sa-territories/links'
import { cn } from '@/lib/utils'

export default function NotInAppNote({ canCreate, className }: { canCreate: boolean; className?: string }) {
  return (
    <span data-testid="not-in-app-note" className={cn('text-xs text-gray-600', className)}>
      Not in the app yet —{' '}
      {canCreate ? (
        <a
          href={CREATE_EMPLOYEE_HREF}
          target="_blank"
          rel="noopener noreferrer"
          title="Opens the employee form in a new tab"
          className="text-blue-700 underline"
        >
          create the employee
        </a>
      ) : (
        'ask HR to create the employee'
      )}
      , then assign
    </span>
  )
}
