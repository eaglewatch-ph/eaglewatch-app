'use client'

interface Props {
  recentChange: { previousDs: number; previousNs: number; currentDs: number; currentNs: number } | null
}

export default function RecomputeBanner({ recentChange }: Props) {
  if (!recentChange) return null
  return (
    <div className="bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 text-xs text-blue-800 mb-3">
      Headcount changed today (was {recentChange.previousDs} DS / {recentChange.previousNs} NS,
      now {recentChange.currentDs} DS / {recentChange.currentNs} NS).
      Standard column updated. Review affected rows.
    </div>
  )
}
