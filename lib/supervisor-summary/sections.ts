// Client-safe: reads the summary's per-section links back out of a notification payload. Only local paths are ever linked.
export const DAILY_SUMMARY_KIND = 'portal.daily_summary'

export type SummarySection = { key: string; label: string; count: number; href: string }

export function summarySections(payload: unknown): SummarySection[] {
  const list = (payload as { sections?: unknown } | null)?.sections
  if (!Array.isArray(list)) return []
  return list.filter((s): s is SummarySection =>
    !!s && typeof s.key === 'string' && typeof s.label === 'string' && typeof s.href === 'string' && /^\/(?![\/\\])/.test(s.href))
}
