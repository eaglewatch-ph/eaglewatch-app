'use client'
// The Dashboard's heading row (both clients): title, today's date, ROG Chart (McDonald's), Print and Export PDF. The PDF
// link carries only `asof`, when it is not today: the PDF covers the whole client and every store. Not printed (the
// print layout has its own header). `today` and `asOf` come from the server. The heading does not wait for the analytics,
// so Print stays off until their report says it is on the page.
import { useEffect } from 'react'
import Link from 'next/link'
import { FileDown, Printer } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { AS_OF_PARAM, formatShortDatePHT } from '@/lib/store-shifts/date-range'
import { createValueStore, useStoreValue } from '@/lib/ui/value-store'

// Whole addresses, so lib/nav's link test can check each one.
const ROUTES: Record<'mcdonalds' | 'planet-sports', { pdf: string; rogChart?: string }> = {
  mcdonalds: {
    pdf: '/dashboard/reports/securityassistant/mcdonalds/store-shifts/pdf',
    rogChart: '/dashboard/reports/securityassistant/mcdonalds/stores',
  },
  'planet-sports': { pdf: '/dashboard/reports/securityassistant/planet-sports/store-shifts/pdf' },
}

const reportOnPage = createValueStore(false)

/** For the component that renders the Dashboard's `.print-root`: Print works only while it is mounted. */
export function usePrintableReport() {
  useEffect(() => {
    reportOnPage.set(true)
    return () => reportOnPage.set(false)
  }, [])
}

export default function DashboardHeading({ client, today, asOf }: {
  client: keyof typeof ROUTES
  today: string
  asOf: string
}) {
  const { pdf, rogChart } = ROUTES[client]
  const canPrint = useStoreValue(reportOnPage)
  const pdfHref = asOf === today ? pdf : `${pdf}?${AS_OF_PARAM}=${asOf}`
  return (
    <PageHeading
      className="print:hidden"
      title="Dashboard"
      caption={`Live roster, ${formatShortDatePHT(today)}`}
      secondary={
        <>
          {rogChart ? (
            <Button variant="outline" asChild>
              <Link href={rogChart}>ROG Chart</Link>
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => window.print()} disabled={!canPrint}>
            <Printer aria-hidden="true" /> Print
          </Button>
          <Button variant="outline" asChild>
            <a href={pdfHref} target="_blank" rel="noopener" title="Export every store to PDF">
              <FileDown aria-hidden="true" /> Export PDF
            </a>
          </Button>
        </>
      }
    />
  )
}
