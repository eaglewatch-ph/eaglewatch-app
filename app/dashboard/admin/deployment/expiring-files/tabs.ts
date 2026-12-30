// app/dashboard/admin/deployment/expiring-files/tabs.ts
// Shared (server + client) tab resolution for the 201 Files Audit page.
// Overview is the default; legacy bookmarks that carry record-table filters
// but no ?tab= land on All records (?tab=records). '?tab=expiring' is the
// pre-revamp name for the record table — kept as an alias.
// '?tab=licences' is the security licence list the Overview calendar's License counts open; it carries ?month= / ?window= like the record
// links do, so an explicit tab must win over the legacy-filter fallback.
export type ExpiringFilesTab = 'overview' | 'records' | 'missing' | 'training' | 'renewals' | 'old-scans' | 'licences' | 'receive' | 'to-check'

// `opts.canViewOldScans === false` (the Old Scans tab needs Human Resources view): a ?tab=old-scans link resolves as if no ?tab= were given.
// Server and client pass the same flag so both pick the same default tab.
// `opts.canViewTraining === false` does the same for ?tab=training, so the server builds the slot of the tab the client shows (a viewer
// without Training access would otherwise get a blank Overview).
// `opts.canReceive === false` does the same for ?tab=receive (recording handed-in originals is for editors).
export function resolveExpiringFilesTab(sp: {
  tab?: string
  window?: string
  month?: string
  type?: string
  detachment?: string
  page?: string
}, opts?: { canViewOldScans?: boolean; canViewTraining?: boolean; canReceive?: boolean }): ExpiringFilesTab {
  if (sp.tab === 'old-scans' && opts?.canViewOldScans === false) return resolveExpiringFilesTab({ ...sp, tab: undefined })
  if (sp.tab === 'training' && opts?.canViewTraining === false) return resolveExpiringFilesTab({ ...sp, tab: undefined })
  if (sp.tab === 'receive' && opts?.canReceive === false) return resolveExpiringFilesTab({ ...sp, tab: undefined })
  if (sp.tab === 'receive') return 'receive'
  if (sp.tab === 'to-check') return 'to-check'
  if (sp.tab === 'licences') return 'licences'
  if (sp.tab === 'missing') return 'missing'
  if (sp.tab === 'training') return 'training'
  if (sp.tab === 'renewals') return 'renewals'
  if (sp.tab === 'old-scans') return 'old-scans'
  if (sp.tab === 'records' || sp.tab === 'expiring') return 'records'
  if (sp.tab === 'overview') return 'overview'
  const hasLegacyFilters =
    sp.window != null || sp.type != null || sp.detachment != null || sp.page != null || sp.month != null
  return hasLegacyFilters ? 'records' : 'overview'
}
