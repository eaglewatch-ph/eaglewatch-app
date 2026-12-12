// The rose dot an admin flag puts in a payroll grid's day header (SA grid and admin grid). Non-interactive: the note's full text is
// also listed under the grid (DayFlagNotes) on the SA page, because a title tooltip is unreachable on a phone.
// `withNote={false}` (the SA grid) uses the short label: DayFlagNotes right above that grid already carries the note, so a screen reader
// would hear it twice. The admin grid keeps the note in the label (no DayFlagNotes there).
export default function DayFlagDot({ note, withNote = true }: { note: string; withNote?: boolean }) {
  const label = withNote ? `Flagged by an admin: ${note}` : 'Flagged by an admin'
  return <span role="img" aria-label={label} title={label} className="inline-block w-2 h-2 rounded-full bg-rose-500" />
}
