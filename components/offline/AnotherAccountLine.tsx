// components/offline/AnotherAccountLine.tsx
// The ONE line the hub's queue lists show for reports that belong to a different account than the
// one signed in on this phone (Fable F2): a count, no label, no error text, no Retry/Discard.
// Pending reports send by themselves when that person signs in; FAILED ones never do (the queue
// drains `pending` only), so that list says they need a retry.

export type AnotherAccountVariant = 'pending' | 'failed'

export function anotherAccountText(count: number, variant: AnotherAccountVariant = 'pending'): string {
  const one = count === 1
  if (variant === 'failed') {
    return `${count} ${one ? 'report' : 'reports'} from another account could not be sent. That person can retry ${one ? 'it' : 'them'} after signing in.`
  }
  return `${count} ${one ? 'report' : 'reports'} from another account ${one ? 'is' : 'are'} waiting on this phone. ${one ? 'It sends' : 'They send'} when that person signs in.`
}

export default function AnotherAccountLine({
  count,
  variant = 'pending',
}: {
  count: number
  variant?: AnotherAccountVariant
}) {
  if (count <= 0) return null
  return <p className="mt-2 text-xs text-gray-500">{anotherAccountText(count, variant)}</p>
}
