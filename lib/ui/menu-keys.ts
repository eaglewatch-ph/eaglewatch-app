// lib/ui/menu-keys.ts
//
// WAI-ARIA menu roving focus (matches AccountMenu's keys): ArrowDown / ArrowUp
// wrap, Home / End jump. Returns true when it handled the key, so the caller
// can preventDefault.
export function moveMenuFocus(key: string, items: HTMLElement[]): boolean {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key) || items.length === 0) return false
  const i = items.indexOf(document.activeElement as HTMLElement)
  const go = (n: number) => items[(n + items.length) % items.length]?.focus()
  if (key === 'ArrowDown') go(i + 1)
  else if (key === 'ArrowUp') go(i < 0 ? items.length - 1 : i - 1)
  else if (key === 'Home') go(0)
  else go(items.length - 1)
  return true
}
