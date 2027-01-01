// The layout a saved order prints with is the one it was saved with.
import type { ComponentType } from 'react'
import type { SheetData } from '../sheet'
import PromotionOrderSheetV1 from './PromotionOrderSheetV1'

export { CURRENT_LAYOUT } from '../sheet'

const LAYOUTS: Record<number, ComponentType<{ data: SheetData }>> = { 1: PromotionOrderSheetV1 }

export function sheetFor(version: number | null): ComponentType<{ data: SheetData }> {
  const sheet = version === null ? undefined : LAYOUTS[version]
  if (!sheet) throw new Error(`Unknown promotion order layout: ${version}`)
  return sheet
}
