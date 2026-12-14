// ResponsiveTable renders BOTH its phone cards and its desktop table (CSS picks one); jsdom has no CSS, so every cell would be found twice.
// For a test about what a row's controls DO (not how it lays out), render only the desktop table. Wire it with:
//   vi.mock('@/components/cards/responsive-table', async () => (await import('@/__tests__/helpers/responsive-table-desktop')).desktopOnly())
import { vi } from 'vitest'
import type { ComponentProps } from 'react'

export async function desktopOnly() {
  const actual = await vi.importActual<typeof import('@/components/cards/responsive-table')>('@/components/cards/responsive-table')
  const Real = actual.default
  return {
    ...actual,
    default: <T,>(props: ComponentProps<typeof Real<T>>) => <Real<T> {...props} view="table" />,
  }
}
