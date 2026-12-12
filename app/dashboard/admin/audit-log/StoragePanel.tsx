import { createAdminClient } from '@/lib/supabase/admin'
import PurgeDialog from './PurgeDialog'

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export default async function StoragePanel() {
  const admin = createAdminClient()
  const { data, error } = await admin.rpc('audit_log_stats').single<{
    row_count: number
    table_bytes: number
    last_30d_count: number
  }>()

  if (error || !data) {
    return (
      <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 text-xs text-gray-500">
        Storage stats unavailable.
      </div>
    )
  }

  return (
    <div className="bg-white border border-gray-200 rounded-lg px-4 py-3">
      <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
        <div>
          <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">Total rows</div>
          <div className="text-lg font-semibold tabular-nums text-gray-900">{data.row_count.toLocaleString()}</div>
        </div>
        <div>
          <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">Table size</div>
          <div className="text-lg font-semibold tabular-nums text-gray-900">{fmtBytes(data.table_bytes)}</div>
        </div>
        <div>
          <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">Last 30 days</div>
          <div className="text-lg font-semibold tabular-nums text-gray-900">{data.last_30d_count.toLocaleString()}</div>
        </div>
        <div className="ml-auto">
          <PurgeDialog />
        </div>
      </div>
    </div>
  )
}
