export default function UnlinkedSlotsBanner({ count }: { count: number }) {
  if (count === 0) return null
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3">
      <p className="text-sm font-semibold text-amber-900">
        ⚠ {count} typed guard name{count === 1 ? '' : 's'} in your stores {count === 1 ? 'isn’t' : 'aren’t'} linked to an employee record.
      </p>
      <p className="text-xs text-amber-800 mt-0.5">
        Tap the amber slots below and pick the guard from the list — typed names don&apos;t appear on rosters or exam pages.
      </p>
    </div>
  )
}
