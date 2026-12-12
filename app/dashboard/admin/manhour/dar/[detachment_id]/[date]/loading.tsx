import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { WIDE_PAGE } from '@/lib/ui/page-width';

export default function Loading() {
  return (
    <main className={cn(WIDE_PAGE, 'py-6')}>
      <Skeleton className="h-8 w-72 mb-4" />
      <Skeleton className="h-6 w-full mb-6" />
      <div className="space-y-3">
        {Array.from({ length: 10 }).map((_, i) => (
          <Skeleton key={i} className="h-16 w-full" />
        ))}
      </div>
    </main>
  );
}
