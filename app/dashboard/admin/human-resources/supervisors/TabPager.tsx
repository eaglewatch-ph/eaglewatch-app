'use client'
// The page links of the Permanent Out, Promotions and Allowance tabs. Client-side so they build on a filter that is still loading.
import ParamLink from '@/components/admin/list/ParamLink'
import { buttonVariants } from '@/components/ui/button'
import { pageNumberItems } from '@/lib/ui/page-numbers'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function TabPager({ view, page, pages }: { view: 'permanent_out' | 'promotions' | 'allowance'; page: number; pages: number }) {
  if (pages <= 1) return null
  return (
    <nav aria-label="Pages" className="flex flex-wrap items-center justify-center gap-2">
      {pageNumberItems(page, pages).map((item) => (typeof item === 'number'
        ? (
          <ParamLink
            key={item}
            mutate={(sp) => {
              sp.set('view', view)
              sp.set('page', String(item))
            }}
            scroll
            aria-label={`Page ${item}`}
            aria-current={item === page ? 'page' : undefined}
            className={cn(buttonVariants({ variant: item === page ? 'default' : 'outline', size: 'sm' }), TAP_ICON_MD, 'tabular-nums')}
          >
            {item}
          </ParamLink>
        )
        : <span key={item} aria-hidden="true" className="px-1 text-sm text-muted-foreground">…</span>))}
    </nav>
  )
}
