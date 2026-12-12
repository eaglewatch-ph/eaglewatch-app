// components/admin/manhour/ManhourNeedsAttention.tsx — server-renderable
// "Needs attention" panel: top flagged single posts + most-regressing detachments.
import Link from 'next/link'
import { FLAG_LABELS, SEVERITY } from '@/lib/manhour/single-post-recon'
import type { AttentionFlaggedPost, AttentionRegressor } from '@/lib/manhour/compliance-overview'
import type { FlagCode } from '@/lib/manhour/single-post-recon'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { biometricsForDetachmentHref } from '@/lib/manhour/biometrics-links'

// Severity → badge classes (mirrors the colors in BiometricsAudit + queue pages)
const SEVERITY_BADGE: Record<string, string> = {
  high: 'bg-red-100 text-red-700 ring-1 ring-red-200',
  medium: 'bg-amber-100 text-amber-700 ring-1 ring-amber-200',
  low: 'bg-gray-100 text-gray-600 ring-1 ring-gray-200',
}

function FlagChip({ flag, count }: { flag: FlagCode; count: number }) {
  const sev = SEVERITY[flag]
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${SEVERITY_BADGE[sev] ?? SEVERITY_BADGE.low}`}
    >
      {FLAG_LABELS[flag]}
      {count > 1 && <span className="opacity-75">×{count}</span>}
    </span>
  )
}

type Props = {
  topFlaggedPosts: AttentionFlaggedPost[]
  regressingDetachments: AttentionRegressor[]
}

export function ManhourNeedsAttention({ topFlaggedPosts, regressingDetachments }: Props) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {/* Left: top flagged single posts */}
      <div className="rounded-lg border border-gray-200 bg-white p-4 flex flex-col gap-3">
        <h3 className="text-sm font-semibold text-gray-900">Top flagged single posts</h3>
        {topFlaggedPosts.length === 0 ? (
          <p className="text-sm text-gray-400">No flags this period.</p>
        ) : (
          <ol className="flex flex-col gap-3">
            {topFlaggedPosts.map((post) => (
              <li key={post.detachment_id} className="flex flex-col gap-1">
                <Link
                  href={`/dashboard/admin/manhour/single-post-recon/${post.detachment_id}`}
                  className={cn('inline-flex items-center md:inline text-sm font-medium text-gray-900 hover:text-indigo-700 hover:underline truncate', TAP_MD)}
                >
                  {post.detachment_name}
                  {post.client_name && (
                    <span className="ml-1 text-xs text-gray-500 font-normal">
                      ({post.client_name})
                    </span>
                  )}
                </Link>
                <div className="flex flex-wrap gap-1">
                  {(Object.entries(post.byFlag) as [FlagCode, number][])
                    .filter(([, count]) => count > 0)
                    .sort(([flagA], [flagB]) => {
                      const sevOrder = { high: 0, medium: 1, low: 2 }
                      return (sevOrder[SEVERITY[flagA]] ?? 2) - (sevOrder[SEVERITY[flagB]] ?? 2)
                    })
                    .map(([flag, count]) => (
                      <FlagChip key={flag} flag={flag} count={count} />
                    ))}
                </div>
                <p className="text-xs text-gray-500">{post.total} total flag{post.total !== 1 ? 's' : ''}</p>
              </li>
            ))}
          </ol>
        )}
      </div>

      {/* Right: most-regressing detachments (biometric violations) */}
      <div className="rounded-lg border border-gray-200 bg-white p-4 flex flex-col gap-3">
        <h3 className="text-sm font-semibold text-gray-900">Most regressing (biometric)</h3>
        {regressingDetachments.length === 0 ? (
          <p className="text-sm text-gray-400">No movement this period.</p>
        ) : (
          <ol className="flex flex-col gap-2">
            {regressingDetachments.map((d) => {
              // Drill into that detachment's biometric uploads (Biometrics Audit ?det=).
              const href = biometricsForDetachmentHref(d.groupKey)
              return (
              <li key={d.groupKey} className="flex items-center justify-between gap-2">
                {href ? (
                  <Link
                    href={href}
                    className={cn('inline-flex items-center md:inline text-sm text-gray-800 hover:text-indigo-700 hover:underline truncate', TAP_MD)}
                  >
                    {d.label}
                  </Link>
                ) : (
                  <span className="text-sm text-gray-800 truncate">{d.label}</span>
                )}
                <span className="shrink-0 inline-flex items-center gap-0.5 rounded-full bg-red-100 text-red-700 ring-1 ring-red-200 px-2 py-0.5 text-xs font-medium tabular-nums">
                  +{d.delta}
                </span>
              </li>
              )
            })}
          </ol>
        )}
      </div>
    </div>
  )
}
