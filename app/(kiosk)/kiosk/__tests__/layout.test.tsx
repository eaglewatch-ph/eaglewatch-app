import { describe, expect, it, vi } from 'vitest'
import { isValidElement, type ReactNode } from 'react'

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: vi.fn(async () => undefined) }))

import KioskLayout from '../layout'
import { Toaster } from '@/components/ui/sonner'

function hasType(node: ReactNode, type: unknown): boolean {
  if (!isValidElement(node)) return Array.isArray(node) && node.some((n) => hasType(n, type))
  if (node.type === type) return true
  return hasType((node.props as { children?: ReactNode }).children, type)
}

describe('KioskLayout', () => {
  // Failure caught: the kiosk sits outside the dashboard layout (the only other Toaster), so the "browser blocked the new tab, Open lesson" toast
  // queued by openPendingTab().show() never rendered and a guard whose browser refused the tab saw nothing happen.
  it('mounts a Toaster so the blocked-tab "Open lesson" fallback is visible on the kiosk', async () => {
    expect(hasType(await KioskLayout({ children: <p>kiosk</p> }), Toaster)).toBe(true)
  })
})
