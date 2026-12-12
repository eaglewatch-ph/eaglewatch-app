// lib/dashboard/export/pdf/ServiceAwardCertificatePdf.tsx
// SERVER-ONLY — @react-pdf/renderer. One-off certificate for a single
// AWARDED service-milestone (Guard Experience loyalty-awards lifecycle,
// experience_milestone_awards). The route wiring this up (awards/
// certificate/route.tsx) only calls renderToBuffer once the award row has
// been confirmed status === 'awarded' — this component assumes that's
// already true and just presents the data.
//
// No Font.register/Arimo here — no peso sign or non-Latin-1 glyph is
// rendered (dates, names, an em dash), same call PostInspectionsReportPdf.tsx
// and ExperiencePdf.tsx make. All widths below are numeric points, never
// percentages (repo react-pdf gotcha).
import { Document, Page, View, Text } from '@react-pdf/renderer'
import { Letterhead, pdfStyles, PDF_COLORS } from './styles'

export type ServiceAwardCertificateData = {
  employeeName: string
  guardCode: string | null
  detachment: string
  milestoneYears: number
  /** Long-form date label, e.g. "July 26, 2026" — already formatted (PHT-safe,
   *  noon-anchored) by the route so the Document stays a pure presenter. */
  anniversaryDateLabel: string
  /** "Awarded <date>" style label, PHT-formatted by the route. */
  awardedLabel: string
  generatedAt: string
}

/** Spelled-out milestone year for the certificate body ("Fifteen (15) Years").
 *  Covers every entry in MILESTONE_YEARS; the numeric fallback keeps the
 *  certificate printable (just less formal) if the ladder ever grows past 30
 *  without this map being extended. */
function milestoneWords(years: number): string {
  const WORDS: Record<number, string> = {
    1: 'One', 5: 'Five', 10: 'Ten', 15: 'Fifteen', 20: 'Twenty',
    25: 'Twenty-Five', 30: 'Thirty',
  }
  return WORDS[years] ?? String(years)
}

export function ServiceAwardCertificatePdf({ data }: { data: ServiceAwardCertificateData }) {
  const yearWord = milestoneYears_yearLabel(data.milestoneYears)
  return (
    <Document>
      <Page size="A4" orientation="landscape" style={certStyles.page}>
        <Letterhead title="Loyalty Award — Certificate of Service" />

        <View style={certStyles.frame}>
          <Text style={certStyles.kicker}>CERTIFICATE OF SERVICE RECOGNITION</Text>

          <View style={certStyles.ruleThin} />

          <Text style={certStyles.presentedTo}>This certificate is proudly presented to</Text>

          <Text style={certStyles.name}>{data.employeeName}</Text>
          {data.guardCode && <Text style={certStyles.guardCode}>Guard Code: {data.guardCode}</Text>}

          <Text style={certStyles.body}>
            in recognition of {milestoneWords(data.milestoneYears)} ({data.milestoneYears}) {yearWord} of dedicated
            and loyal service{'\n'}with Eaglewatch Security Services, {data.detachment}
          </Text>

          <View style={certStyles.metaRow}>
            <Text style={certStyles.metaText}>Anniversary Date: {data.anniversaryDateLabel}</Text>
            <Text style={certStyles.metaText}>{data.awardedLabel}</Text>
          </View>

          <View style={certStyles.signatureRow}>
            <View style={certStyles.sigBlock}>
              <View style={certStyles.sigLine} />
              <Text style={certStyles.sigCaption}>Authorized Signature</Text>
            </View>
            <View style={certStyles.sigBlock}>
              <View style={certStyles.sigLine} />
              <Text style={certStyles.sigCaption}>Date</Text>
            </View>
          </View>
        </View>

        <View style={pdfStyles.footer}>
          <Text style={pdfStyles.footerText}>Eaglewatch Security Services — Loyalty Awards</Text>
          <Text style={pdfStyles.footerText}>Generated {data.generatedAt}</Text>
        </View>
      </Page>
    </Document>
  )
}

function milestoneYears_yearLabel(years: number): string {
  return years === 1 ? 'Year' : 'Years'
}

const certStyles = {
  page: {
    ...pdfStyles.page,
    paddingTop: 24,
    paddingBottom: 24,
    paddingHorizontal: 40,
  },
  frame: {
    marginTop: 18,
    borderWidth: 1.5,
    borderColor: PDF_COLORS.navy,
    paddingVertical: 36,
    paddingHorizontal: 48,
    alignItems: 'center' as const,
  },
  kicker: {
    fontSize: 16,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.navy,
    letterSpacing: 2,
    textAlign: 'center' as const,
  },
  ruleThin: {
    marginTop: 10,
    marginBottom: 18,
    width: 160,
    borderTopWidth: 1,
    borderTopColor: PDF_COLORS.border,
  },
  presentedTo: {
    fontSize: 10,
    color: PDF_COLORS.muted,
    textAlign: 'center' as const,
  },
  name: {
    marginTop: 12,
    fontSize: 24,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.ink,
    textAlign: 'center' as const,
  },
  guardCode: {
    marginTop: 4,
    fontSize: 9,
    color: PDF_COLORS.faint,
    textAlign: 'center' as const,
  },
  body: {
    marginTop: 18,
    fontSize: 12,
    lineHeight: 1.6,
    color: PDF_COLORS.text,
    textAlign: 'center' as const,
  },
  metaRow: {
    marginTop: 20,
    flexDirection: 'row' as const,
    gap: 28,
  },
  metaText: {
    fontSize: 8.5,
    color: PDF_COLORS.muted,
  },
  signatureRow: {
    marginTop: 46,
    flexDirection: 'row' as const,
    gap: 60,
  },
  sigBlock: {
    width: 190,
    alignItems: 'center' as const,
  },
  sigLine: {
    width: 190,
    borderBottomWidth: 1,
    borderBottomColor: PDF_COLORS.ink,
  },
  sigCaption: {
    marginTop: 4,
    fontSize: 8,
    color: PDF_COLORS.muted,
    textTransform: 'uppercase' as const,
    letterSpacing: 0.5,
  },
}
