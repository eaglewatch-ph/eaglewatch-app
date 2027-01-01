// One PDF: an optional cover sheet, then each saved order in the layout it was saved with.
import { Document } from '@react-pdf/renderer'
import { sheetData } from '../sheet'
import type { SavedOrder } from '../types'
import CoverSheet, { type CoverData } from './CoverSheet'
import { sheetFor } from './layouts'

export default function PromotionOrderPack({ cover, orders }: { cover?: CoverData; orders: SavedOrder[] }) {
  return (
    <Document>
      {cover && <CoverSheet data={cover} />}
      {orders.map((order) => {
        const Sheet = sheetFor(order.layoutVersion)
        return <Sheet key={order.id} data={sheetData(order)} />
      })}
    </Document>
  )
}
