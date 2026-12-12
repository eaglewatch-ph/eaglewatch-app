/** Small group chip next to a store name (extra E2). Server- or client-renderable. */
export default function GroupChip({ label }: { label: string | null }) {
  if (!label) return null
  return (
    <span className="ml-2 inline-flex items-center rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 whitespace-nowrap">
      {label}
    </span>
  )
}
