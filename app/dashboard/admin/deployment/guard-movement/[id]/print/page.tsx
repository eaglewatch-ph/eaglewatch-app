import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import PrintView from './PrintView'
import { loadAoPrintData, resolveAoSignatureImages } from './load-print-data'

export const dynamic = 'force-dynamic'

// Clean document title — this is what a browser's print header shows if the user
// leaves "Headers and footers" on (better than the default "Eaglewatch").
export const metadata = { title: 'Assignment Order' }

export default async function AssignmentOrderPrintPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  // Here as well as in the layout: the loader reads the site phone with the service role.
  await requireAdmin()
  const { id } = await params
  const r = await loadAoPrintData(await createClient(), id)
  if (!r.ok) return <div className="p-6 text-sm text-gray-500">{r.message}</div>
  return <PrintView {...r.props} signatureImages={await resolveAoSignatureImages([r.props])} />
}
