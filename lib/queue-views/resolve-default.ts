// lib/queue-views/resolve-default.ts
// Pure precedence for which saved view should auto-apply on a clean page open:
// the user's personal default (if it still resolves to a view they can see),
// else the page's team default, else nothing. Returns the view's query string
// to apply, or null. An empty query is treated as "no default" (a view with no
// filters would be a confusing no-op redirect).
import type { SavedView } from './types'

export function resolveDefaultViewQuery(args: {
  personalDefaultId: string | null
  views: SavedView[]
}): string | null {
  const { personalDefaultId, views } = args
  const personal = personalDefaultId
    ? views.find((v) => v.id === personalDefaultId)
    : undefined
  const team = views.find((v) => v.is_team_default)
  const chosen = personal ?? team
  if (!chosen) return null
  return chosen.query.length > 0 ? chosen.query : null
}
