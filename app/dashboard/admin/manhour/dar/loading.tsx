// app/dashboard/admin/manhour/dar/loading.tsx
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { WIDE_PAGE } from '@/lib/ui/page-width';

export default function Loading() {
  return (
    <main className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-4 w-72" />

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-20" />
        ))}
      </div>

      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-32 w-full" />
      <Skeleton className="h-10 w-full" />

      <div className="space-y-2">
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className="h-14 w-full" />
        ))}
      </div>
    </main>
  );
}
