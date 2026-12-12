'use client'
// components/uir-stats/charts/TreemapChart.impl.tsx — area → city → site as nested boxes sized by count,
// shaded by Red+Blue share. Leaves (depth 3) are clickable when onLeaf is given.
import { Treemap } from 'recharts'
import { ChartContainer, type ChartConfig } from '@/components/ui/chart'
import type { TreemapNode } from '@/lib/uir-stats/where-when'

type Props = { data: TreemapNode[]; height?: number; onLeaf?: (detachmentId: string, name: string) => void }
const CONFIG: ChartConfig = { size: { label: 'UIRs', color: '#2563eb' } }

/** 0 → pale blue, 0.5+ → deep red-ish. Share is Red+Blue ÷ total for that box. */
export function shadeFor(share: number): string {
  const t = Math.max(0, Math.min(1, share / 0.5))
  const r = Math.round(191 + (185 - 191) * t), g = Math.round(219 + (28 - 219) * t), b = Math.round(254 + (28 - 254) * t)
  return `rgb(${r},${g},${b})`
}

/**
 * What recharts hands the custom cell. `size` / `share` / `detachment_id` come off OUR
 * TreemapNode and every one of them is OPTIONAL here, because recharts renders the cell
 * for a node we never supplied: it wraps `data` in a synthetic root
 * (`{ children: data, x, y, width, height }`, Treemap.getDerivedStateFromProps) and
 * `renderAllNodes()` calls `renderNode(formatRoot, formatRoot)` on it first. That root
 * carries only recharts' own computed `value` (the summed dataKey) and `depth: 0`.
 * Typing `size: number` here is what let `size.toLocaleString()` compile and then throw
 * at render — tsc cannot see that recharts invents a node.
 */
type CellProps = {
  x: number; y: number; width: number; height: number; depth: number; name?: string
  size?: number; share?: number; detachment_id?: string | null
  /** recharts' own summed dataKey. Present on every node, ours and the root alike. */
  value?: number
}

export function TreemapChart({ data, height = 280, onLeaf }: Props) {
  if (data.length === 0) return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>No data</div>
  const Cell = (p: CellProps) => {
    const { x, y, width, height: h, depth, name = '', size, value, share = 0, detachment_id } = p
    // depth 0 is the synthetic root: a rect the size of the whole canvas with no row of
    // ours behind it. Painting it draws a meaningless white outline and, worse, gives
    // screen readers an unnamed ": 40 UIRs" <title> covering the entire chart.
    if (depth === 0) return null
    const n = size ?? value ?? 0
    const leaf = depth === 3
    const showLabel = width > 48 && h > 18
    return (
      /* tap-ok: a treemap leaf's whole point is that its box is sized PROPORTIONALLY to
         its count — forcing a 44px minimum defeats the visualization. AreaCityCard's
         "bars" mode (a real <button> list, TAP_MD-sized) is the tap-friendly equivalent
         for the same drill; this SVG mark is a bonus for a precise pointer. */
      <g onClick={leaf && onLeaf && detachment_id ? () => onLeaf(detachment_id, name) : undefined} style={{ cursor: leaf && onLeaf ? 'pointer' : undefined }}>
        <rect x={x} y={y} width={width} height={h} rx={2}
          fill={leaf ? shadeFor(share) : 'none'} stroke={depth === 1 ? '#111827' : depth === 2 ? '#6b7280' : '#ffffff'} strokeWidth={depth === 1 ? 2 : 1} />
        {showLabel && depth >= 2 && (
          <text x={x + 4} y={y + 12} fontSize={depth === 2 ? 11 : 10} fontWeight={depth === 2 ? 600 : 400} fill={leaf && share > 0.3 ? '#fff' : '#111827'}>
            {name.length > width / 6 ? `${name.slice(0, Math.max(3, Math.floor(width / 6) - 1))}…` : name}{leaf ? ` ${n.toLocaleString('en-PH')}` : ''}
          </text>
        )}
        <title>{`${name}: ${n.toLocaleString('en-PH')} UIRs · ${Math.round(share * 100)}% Red+Blue`}</title>
      </g>
    )
  }
  return (
    <ChartContainer config={CONFIG} style={{ height }} className="w-full">
      <Treemap data={data} dataKey="size" nameKey="name" aspectRatio={4 / 3} isAnimationActive={false} content={<Cell {...({} as CellProps)} />} />
    </ChartContainer>
  )
}
