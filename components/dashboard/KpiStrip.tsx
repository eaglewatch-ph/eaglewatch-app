// components/dashboard/KpiStrip.tsx
import { KpiTile } from './KpiTile'

export type KpiTileData = React.ComponentProps<typeof KpiTile>

type KpiStripProps = { tiles: KpiTileData[] }

export function KpiStrip({ tiles }: KpiStripProps) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2.5">
      {tiles.map((tile) => <KpiTile key={tile.label} {...tile} />)}
    </div>
  )
}
