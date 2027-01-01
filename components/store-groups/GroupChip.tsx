import { StatusChip } from '@/components/ui/status-chip'

/** Small group chip next to a store name (extra E2). Server- or client-renderable. */
export default function GroupChip({ label }: { label: string | null }) {
  if (!label) return null
  // A label, not a status: the neutral chip has no icon; the blue keeps it reading as the group mark it was.
  return <StatusChip tone="neutral" className="ml-2 whitespace-nowrap bg-info-bg text-info-fg">{label}</StatusChip>
}
