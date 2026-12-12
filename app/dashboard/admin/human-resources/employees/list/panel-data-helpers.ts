const PRIORITY: Record<string, number> = {
  flagged: 0,
  needs_review: 1,
  pending: 2,
}

export function sortRecentActivity<T extends { status: string; date: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const pa = PRIORITY[a.status] ?? 10
    const pb = PRIORITY[b.status] ?? 10
    if (pa !== pb) return pa - pb
    return b.date.localeCompare(a.date)
  })
}
