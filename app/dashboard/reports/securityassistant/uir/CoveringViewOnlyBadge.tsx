/** The row is readable only through a coverage window (the viewer covers this site on that date): reading, no reviewing. */
export function CoveringViewOnlyBadge() {
  return (
    <span className="ml-1 inline-flex items-center rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[10px] font-medium text-blue-700">
      Covering — view only
    </span>
  )
}
