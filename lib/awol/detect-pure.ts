// lib/awol/detect-pure.ts
// Pure no-show classification. PHT date strings 'YYYY-MM-DD' in/out.
export function daysSince(from: string, to: string): number {
  const a = Date.parse(from + 'T00:00:00Z')
  const b = Date.parse(to + 'T00:00:00Z')
  return Math.round((b - a) / 86_400_000)
}

export function isNoShowCandidate(input: {
  status: string
  lastPresent: string | null
  today: string
  thresholdDays: number
}): boolean {
  if (input.status !== 'on_duty') return false   // out-statuses covered by the overdue-leave source
  if (!input.lastPresent) return false            // no attendance → handled separately
  return daysSince(input.lastPresent, input.today) >= input.thresholdDays
}
