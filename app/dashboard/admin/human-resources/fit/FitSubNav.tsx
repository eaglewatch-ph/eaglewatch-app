'use client'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Target, TriangleAlert, SlidersHorizontal, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const ITEMS: { href: string; label: string; icon: LucideIcon }[] = [
  { href: '/dashboard/admin/human-resources/fit', label: 'Suggest placements', icon: Target },
  { href: '/dashboard/admin/human-resources/fit/mismatches', label: 'Mismatched deployments', icon: TriangleAlert },
  { href: '/dashboard/admin/human-resources/fit/settings', label: 'Weights', icon: SlidersHorizontal },
]

export function FitSubNav() {
  const path = usePathname()
  return (
    <nav className="flex gap-1 border-b text-sm" aria-label="Guard fit sections">
      {ITEMS.map((it) => {
        const active = it.href === '/dashboard/admin/human-resources/fit' ? path === it.href : path.startsWith(it.href)
        const Icon = it.icon
        return (
          <Link
            key={it.href}
            href={it.href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              TAP_MD,
              '-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 transition-colors',
              active
                ? 'border-primary font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground',
            )}
          >
            <Icon className="size-4" aria-hidden />
            {it.label}
          </Link>
        )
      })}
    </nav>
  )
}
