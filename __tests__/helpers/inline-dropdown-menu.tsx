// A stand-in for components/ui/dropdown-menu that renders every item inline: Radix opens the menu on pointer events jsdom does not
// synthesise. Use: vi.mock('@/components/ui/dropdown-menu', async () => (await import('@/__tests__/helpers/inline-dropdown-menu')).inlineDropdownMenu)
import type { ReactNode } from 'react'

const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>
const Item = ({ children, onClick, onSelect, asChild, disabled }: {
  children?: ReactNode; onClick?: () => void; onSelect?: (e: Event) => void; asChild?: boolean; disabled?: boolean
}) => (asChild ? <>{children}</> : (
  <button type="button" disabled={disabled} onClick={() => { onClick?.(); onSelect?.(new Event('select')) }}>{children}</button>
))

export const inlineDropdownMenu = {
  DropdownMenu: Pass, DropdownMenuTrigger: Pass, DropdownMenuContent: Pass, DropdownMenuItem: Item,
  DropdownMenuSeparator: () => <hr />, DropdownMenuLabel: Pass,
}
