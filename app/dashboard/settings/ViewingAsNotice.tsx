// app/dashboard/settings/ViewingAsNotice.tsx

const DEFAULT_MESSAGE = "You're viewing as someone else — changes here aren't saved."

/** One notice for every Settings section affected while viewing as someone else (guardOwnPrefWrite refuses the saves). */
export default function ViewingAsNotice({ message = DEFAULT_MESSAGE }: { message?: string }) {
  return (
    <p role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
      {message}
    </p>
  )
}
