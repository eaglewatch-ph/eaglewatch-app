'use client'

import { TooltipProvider } from '@/components/ui/tooltip'

// Tiny client-only shim that fixes a radix-ui 1.4.3 SSR quirk: when
// TooltipProvider is rendered directly from a Server Component (the
// dashboard layout), React 19 + radix sometimes can't see the Provider
// context from deeply-nested Client Component leaves during SSR. Wrapping
// it in an explicit client boundary makes the Provider scope unambiguous.
export default function TooltipProviderShell({
  children,
  delayDuration = 150,
}: {
  children: React.ReactNode
  delayDuration?: number
}) {
  return <TooltipProvider delayDuration={delayDuration}>{children}</TooltipProvider>
}
