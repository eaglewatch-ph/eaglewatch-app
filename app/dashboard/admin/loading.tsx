// app/dashboard/admin/loading.tsx
import { CardLoadingSkeleton } from '@/components/dashboard/CardLoadingSkeleton'

export default function AdminDashboardLoading() {
  return (
    <div className="p-6 space-y-4">
      <div className="h-7 w-32 bg-gray-200 rounded animate-pulse" />
      <div className="grid grid-cols-2 md:grid-cols-6 gap-2.5">
        {Array.from({ length: 6 }).map((_, i) => <CardLoadingSkeleton key={i} rows={2} />)}
      </div>
      <div className="space-y-2.5">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="h-32 bg-white border border-gray-200 rounded-lg animate-pulse" />
        ))}
      </div>
    </div>
  )
}
