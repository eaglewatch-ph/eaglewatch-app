// lib/queue-views/types.ts
export type SavedViewScope = 'personal' | 'shared'

export type SavedView = {
  id: string
  page_key: string
  name: string
  query: string
  scope: SavedViewScope
  owner_id: string
  is_team_default: boolean
}

// Everything the SavedViews popover needs in one fetch.
export type SavedViewsPayload = {
  personal: SavedView[]
  shared: SavedView[]
  teamDefaultId: string | null
  personalDefaultId: string | null
  canManageShared: boolean
}
