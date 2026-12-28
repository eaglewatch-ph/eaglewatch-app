'use client'

// components/PausedOnMovedCheck.tsx
// Unmounts the layout's automatic account work while /dashboard/moved asks "Is this you?" (#397): nobody has confirmed
// whose phone session this is yet. The children mount and start as usual once the path changes to the next page.

import { usePathname } from 'next/navigation'
import { MOVED_PATH } from '@/lib/moved-address'

export default function PausedOnMovedCheck({ children }: { children: React.ReactNode }) {
  return usePathname() === MOVED_PATH ? null : children
}
