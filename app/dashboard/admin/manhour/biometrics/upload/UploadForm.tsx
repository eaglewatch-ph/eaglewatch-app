// app/dashboard/admin/manhour/biometrics/upload/UploadForm.tsx
'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { importBiometricExport } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'

type Detachment = {
  id: string
  name: string
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
  md_bdo_pattern: string | null
}

type RequiredField = {
  key: keyof Detachment
  label: string
}

const REQUIRED_FIELDS: RequiredField[] = [
  { key: 'duty_ds_start', label: 'Day-shift start' },
  { key: 'duty_ds_end', label: 'Day-shift end' },
  { key: 'duty_ns_start', label: 'Night-shift start' },
  { key: 'duty_ns_end', label: 'Night-shift end' },
  { key: 'md_bdo_pattern', label: 'MD-BDO pattern' },
]

function missingDutyFields(d: Detachment | undefined): RequiredField[] {
  if (!d) return []
  return REQUIRED_FIELDS.filter(f => {
    const v = d[f.key]
    return v === null || v === undefined || v === ''
  })
}

export default function UploadForm({ detachments }: { detachments: Detachment[] }) {
  const router = useRouter()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detachmentId, setDetachmentId] = useState('')

  const selectedDetachment = useMemo(
    () => detachments.find(d => d.id === detachmentId),
    [detachments, detachmentId],
  )
  const missing = useMemo(() => missingDutyFields(selectedDetachment), [selectedDetachment])

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setSubmitting(true)
    setError(null)

    const fd = new FormData(e.currentTarget)
    let navigating = false
    try {
      const res = await importBiometricExport(fd)
      if (!res.ok) {
        setError(res.error)
        return
      }
      navigating = true // stay busy until the batch page loads (no double submit)
      router.push(`/dashboard/admin/manhour/biometrics/${res.batchId}`)
    } catch (err) {
      if (isNextRedirect(err)) return // navigation in progress — no toast
      addBreadcrumbLazy('action.rejected', 'biometrics:upload')
      // The call rejected, so the batch may exist, but this page shows only the form and the detachment
      // list (no uploaded data): nothing to repaint, so no router.refresh().
      toast.error(actionFailureText(err, maybeDoneText('Upload', 'imported (check the batch list)')))
    } finally {
      if (!navigating) setSubmitting(false)
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div>
        <label className="block text-sm font-medium mb-1">Detachment</label>
        <select
          name="detachment_id"
          required
          value={detachmentId}
          onChange={e => setDetachmentId(e.target.value)}
          className={cn('w-full border border-stone-300 rounded-md p-2', TAP_SELECT_MD)}
        >
          <option value="">Select a biometrics-mode detachment...</option>
          {detachments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        {detachments.length === 0 && (
          <p className="text-xs text-amber-700 mt-1">
            No detachments are tagged with timekeeping_mode='biometrics'. Set one in master-list first.
          </p>
        )}
        {selectedDetachment && missing.length > 0 && (
          <div className="mt-2 p-3 bg-amber-50 border border-amber-300 rounded text-sm text-amber-900" role="alert">
            <p className="font-semibold mb-1">Configuration missing</p>
            <p className="mb-2">
              <strong>{selectedDetachment.name}</strong> has no value for{' '}
              {missing.map((f, i) => (
                <span key={f.key}>
                  {i > 0 && (i === missing.length - 1 ? ' and ' : ', ')}
                  <code className="bg-amber-100 px-1 rounded text-xs">{f.label}</code>
                </span>
              ))}.
            </p>
            <p className="text-xs">
              The importer needs these to disambiguate scans into day/night shifts and
              compute MD-BDO. Uploading now will store the raw scans but produce 0
              events and 0 violations. Configure under{' '}
              <em>Master list → Detachments → edit → Timekeeping & DAR tab</em> first
              for a useful ingestion.
            </p>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-sm font-medium mb-1">Period start</label>
          <input type="date" name="period_start" required className={cn('w-full border border-stone-300 rounded-md p-2', TAP_MD)} />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1">Period end</label>
          <input type="date" name="period_end" required className={cn('w-full border border-stone-300 rounded-md p-2', TAP_MD)} />
        </div>
      </div>

      <div>
        <label className="block text-sm font-medium mb-1">CrossChex export (.csv or .xlsx)</label>
        <input
          type="file"
          name="file"
          accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          required
          className={cn('w-full text-sm', TAP_MD)}
        />
      </div>

      {error && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded text-sm text-rose-800">{error}</div>
      )}

      <button
        type="submit"
        disabled={submitting}
        className={cn('w-full px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50', TAP_MD)}
      >
        {submitting ? 'Processing…' : 'Upload and ingest'}
      </button>
    </form>
  )
}
