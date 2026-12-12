// A queue row's "N AI suggestions" pill (3c). Not interactive — the row itself opens the sheet.
export default function UirAiChip({ count }: { count: number }) {
  if (!(count > 0)) return null
  return (
    <span className="inline-flex items-center rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-medium text-violet-800" title="Undecided AI grammar suggestions">
      {count} AI suggestion{count === 1 ? '' : 's'}
    </span>
  )
}
