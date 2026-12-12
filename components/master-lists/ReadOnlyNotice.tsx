// Server component — the standard "your classification can look but not touch"
// banner for a master-list page. Same amber treatment as the equivalent notices
// on Document Types and the employee Documents tab, so a read-only admin meets
// one consistent explanation across the admin surface.

export default function ReadOnlyNotice({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
      {children}
    </div>
  )
}
