// lib/website-leads/proposal-pdf.tsx
// react-pdf Document for the outbound client proposal letter.
//
// SERVER-ONLY — uses @react-pdf/renderer + path. Never import from client
// components. Only import from server actions, route handlers, or other
// server-only PDF files.

import React from 'react'
import { Document, Page, View, Text, Image, StyleSheet, Font } from '@react-pdf/renderer'
import path from 'path'
import { type ProposalPricing, formatPeso } from '@/lib/website-leads/proposal'
import type { ProposalSignatory } from '@/lib/website-leads/proposal-signatory'
import { proposalContactMobile, proposalReplyTo } from '@/lib/website-leads/proposal-contact'
import { PDF_COLORS, LOGO_PATH } from '@/lib/dashboard/export/pdf/styles'

// ---------------------------------------------------------------------------
// Arimo font registration (required for the ₱ glyph — Helvetica renders it as ±)
// ---------------------------------------------------------------------------
const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'),    fontWeight: 'bold' },
  ],
})

// ---------------------------------------------------------------------------
// Prop types
// ---------------------------------------------------------------------------

export type ProposalInquiry = {
  company: string
  contact_person: string
  num_guards: number | null
  site_details: string | null
}

// ---------------------------------------------------------------------------
// Local styles (branded proposal letter layout)
// ---------------------------------------------------------------------------

const ls = StyleSheet.create({
  // Page: A4, standard page margins; header band uses negative margins to bleed full-width
  page: {
    paddingTop: 0,
    paddingBottom: 20,
    paddingHorizontal: 28,
    fontSize: 10,
    fontFamily: 'Arimo',
    color: PDF_COLORS.text,
    flexDirection: 'column',
  },

  // ── Navy header band ────────────────────────────────────────────────────
  // Negative horizontal margin breaks out of the page's paddingHorizontal=28
  // so the band spans the full page width.
  headerBand: {
    backgroundColor: PDF_COLORS.navy,
    marginHorizontal: -28,
    paddingHorizontal: 28,
    paddingVertical: 16,
    marginBottom: 0,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  // White chip wrapping the logo for contrast on navy
  logoChip: {
    backgroundColor: '#ffffff',
    borderRadius: 6,
    padding: 5,
  },
  logoImg: {
    width: 42,
    height: 40,
  },
  agencyRightBlock: {
    marginLeft: 12,
    flex: 1,
  },
  agencyNameBand: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#ffffff',
    letterSpacing: 0.3,
  },
  agencyTagline: {
    fontSize: 8.5,
    color: '#cbd5e1',
    marginTop: 2,
  },
  // agency identity mirrors lib/dashboard/export/pdf/styles.tsx Letterhead
  addressLine: {
    fontSize: 8,
    color: '#cbd5e1',
    marginTop: 2,
    lineHeight: 1.4,
  },

  // ── Body wrapper — no extra padding needed (page already has paddingHorizontal)
  body: {
    flex: 1,
  },

  // ── Meta strip ──────────────────────────────────────────────────────────
  metaStrip: {
    marginTop: 14,
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 20,
    marginBottom: 0,
  },
  metaItem: {
    flexDirection: 'row',
    gap: 4,
    alignItems: 'baseline',
  },
  metaLabel: {
    fontSize: 8,
    color: PDF_COLORS.faint,
  },
  metaValue: {
    fontSize: 9.5,
    color: PDF_COLORS.ink,
    fontWeight: 'bold',
  },

  // ── Document title ───────────────────────────────────────────────────────
  docTitle: {
    fontSize: 12.5,
    fontWeight: 'bold',
    color: PDF_COLORS.navy,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginTop: 16,
    paddingBottom: 4,
    borderBottomWidth: 2,
    borderBottomColor: PDF_COLORS.navy,
    alignSelf: 'flex-start',
    marginBottom: 14,
  },

  // ── Addressee block ──────────────────────────────────────────────────────
  addresseeBlock: {
    marginBottom: 8,
    lineHeight: 1.5,
  },
  addresseeLine: {
    fontSize: 10,
    color: PDF_COLORS.ink,
    lineHeight: 1.5,
  },

  // ── Salutation ───────────────────────────────────────────────────────────
  salutation: {
    fontSize: 10,
    marginTop: 8,
    marginBottom: 10,
    color: PDF_COLORS.ink,
  },

  // ── Body paragraphs ──────────────────────────────────────────────────────
  paragraph: {
    fontSize: 10,
    lineHeight: 1.5,
    marginBottom: 8,
    textAlign: 'justify',
    color: PDF_COLORS.text,
  },

  // ── Deployment bullets ───────────────────────────────────────────────────
  sectionHeading: {
    fontSize: 9.5,
    fontWeight: 'bold',
    color: PDF_COLORS.navy,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginTop: 10,
    marginBottom: 4,
  },
  bulletList: {
    marginBottom: 10,
  },
  bulletRow: {
    flexDirection: 'row',
    marginBottom: 3,
    paddingLeft: 8,
  },
  bulletMarker: {
    width: 8,
    height: 8,
    marginTop: 2,
    marginRight: 6,
    backgroundColor: PDF_COLORS.navy,
    borderRadius: 0,
    flexShrink: 0,
  },
  bulletText: {
    flex: 1,
    fontSize: 10,
    lineHeight: 1.5,
    color: PDF_COLORS.text,
  },

  // ── Pricing section ──────────────────────────────────────────────────────
  pricingIntro: {
    fontSize: 10,
    lineHeight: 1.5,
    marginBottom: 8,
    color: PDF_COLORS.text,
    textAlign: 'justify',
  },

  // Quotation table
  table: {
    marginBottom: 0,
  },
  // Navy header row
  tableHeaderRow: {
    flexDirection: 'row',
    backgroundColor: PDF_COLORS.navy,
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  th: {
    fontSize: 8.5,
    fontWeight: 'bold',
    color: '#ffffff',
    textTransform: 'uppercase',
    letterSpacing: 0.3,
  },
  // Data row
  tableDataRow: {
    flexDirection: 'row',
    backgroundColor: '#ffffff',
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderBottomWidth: 0.5,
    borderBottomColor: PDF_COLORS.borderLt,
    borderLeftWidth: 0.5,
    borderLeftColor: PDF_COLORS.borderLt,
    borderRightWidth: 0.5,
    borderRightColor: PDF_COLORS.borderLt,
  },
  td: {
    fontSize: 9.5,
    color: PDF_COLORS.text,
  },

  // Column widths
  colDesc:  { flex: 3 },
  colQty:   { width: 36, textAlign: 'center' },
  colRate:  { flex: 2, textAlign: 'right' },
  colTotal: { flex: 2, textAlign: 'right' },

  // Highlighted annual total row
  annualTotalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#eef2f7',
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderTopWidth: 1.5,
    borderTopColor: PDF_COLORS.navy,
    marginBottom: 6,
  },
  annualTotalLabel: {
    fontSize: 9.5,
    fontWeight: 'bold',
    color: PDF_COLORS.navy,
  },
  annualTotalValue: {
    fontSize: 10.5,
    fontWeight: 'bold',
    color: PDF_COLORS.navy,
  },

  termsNote: {
    fontSize: 7.5,
    color: PDF_COLORS.faint,
    lineHeight: 1.4,
    marginBottom: 10,
  },

  // ── Closing + signature ──────────────────────────────────────────────────
  closing: {
    fontSize: 10,
    lineHeight: 1.5,
    marginBottom: 10,
    color: PDF_COLORS.text,
    textAlign: 'justify',
  },
  signatureBlock: {
    marginTop: 6,
  },
  signatureOpening: {
    fontSize: 10,
    marginBottom: 36,
    color: PDF_COLORS.text,
  },
  signatureName: {
    fontSize: 10,
    fontWeight: 'bold',
    color: PDF_COLORS.ink,
  },
  signatureTitle: {
    fontSize: 10,
    color: PDF_COLORS.muted,
    marginTop: 1,
  },
  signatureAgency: {
    fontSize: 10,
    color: PDF_COLORS.muted,
    marginTop: 1,
  },
  signatureContact: {
    fontSize: 10,
    color: PDF_COLORS.muted,
    marginTop: 1,
  },

  // ── Footer — sits after signature, full page-width border
  footer: {
    marginTop: 16,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: PDF_COLORS.borderLt,
  },
  footerLine: {
    fontSize: 7,
    color: PDF_COLORS.faint,
    lineHeight: 1.5,
  },
})

// ---------------------------------------------------------------------------
// Helper — format generatedAt (ISO) as long PHT date
// ---------------------------------------------------------------------------

function formatGeneratedDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('en-PH', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })
  } catch {
    return iso
  }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const AGENCY_NAME = 'Eaglewatch Security Services'

// owner-editable: update this list to match current service offering
const DEPLOYMENT_BULLETS = [
  'Licensed, trained, and background-screened security personnel',
  'Dedicated supervision and regular roving inspection',
  'Complete uniforms and standard-issue equipment',
  'Full PADPAO / DOLE / PNP-SOSIA compliance and statutory benefits',
  '24/7 operations monitoring and incident reporting',
]

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export function InquiryProposalPdf({
  inquiry,
  pricing,
  generatedAt,
  signatory,
}: {
  inquiry: ProposalInquiry
  pricing: ProposalPricing | null
  generatedAt: string
  /** Signature block (name + title from settings); a blank name is left out. */
  signatory: ProposalSignatory
}): React.ReactElement {
  const dateStr = formatGeneratedDate(generatedAt)
  const signatoryName = signatory.name.trim()
  const replyTo = proposalReplyTo()
  const mobile = proposalContactMobile()

  // Build the deployment sentence.
  // Use the admin-overridden guard count from pricing when present, so the
  // prose and the quotation table always name the same number.
  const effectiveGuards = pricing ? pricing.guards : inquiry.num_guards
  const numGuards = effectiveGuards != null && effectiveGuards > 0
    ? effectiveGuards
    : null
  const site = inquiry.site_details && inquiry.site_details.trim() !== ''
    ? inquiry.site_details.trim()
    : null

  const deploymentSentence = numGuards != null
    ? `Based on your inquiry, we are pleased to propose the deployment of approximately ${numGuards} trained security guard${numGuards === 1 ? '' : 's'} for ${site ?? 'your site'}.`
    : `Based on your inquiry, we are pleased to propose a security guard deployment for your site as described in your inquiry.`

  return (
    <Document>
      <Page size="A4" style={ls.page}>

        {/* 1. Navy header band */}
        <View style={ls.headerBand}>
          <View style={ls.headerRow}>
            {/* Logo in white chip for contrast on navy */}
            <View style={ls.logoChip}>
              <Image src={LOGO_PATH} style={ls.logoImg} />
            </View>
            {/* Agency name + tagline */}
            <View style={ls.agencyRightBlock}>
              <Text style={ls.agencyNameBand}>EAGLEWATCH SECURITY SERVICES</Text>
              <Text style={ls.agencyTagline}>
                Licensed Private Security Agency · PADPAO Member · DOLE / PNP-SOSIA Compliant
              </Text>
            </View>
          </View>
          {/* agency identity mirrors lib/dashboard/export/pdf/styles.tsx Letterhead */}
          <Text style={ls.addressLine}>
            Mezzanine Flr., Prosperity West Center, 92-A West Ave., Q.C. · P.O. Box 2076, Zip 1160 QC Central Post Office
          </Text>
          <Text style={ls.addressLine}>
            Tel.: 920-7181 · 373-5881 to 86 · Telefax: 373-0007 · 371-3278
          </Text>
        </View>

        {/* Body content — padded container */}
        <View style={ls.body}>

          {/* 2. Meta strip */}
          <View style={ls.metaStrip}>
            <View style={ls.metaItem}>
              <Text style={ls.metaLabel}>Date:</Text>
              <Text style={ls.metaValue}>{dateStr}</Text>
            </View>
            <View style={ls.metaItem}>
              <Text style={ls.metaLabel}>Prepared for:</Text>
              <Text style={ls.metaValue}>{inquiry.company}</Text>
            </View>
          </View>

          {/* 3. Document title with navy underline accent */}
          <Text style={ls.docTitle}>Proposal for Security Guard Services</Text>

          {/* 4. Addressee block */}
          <View style={ls.addresseeBlock}>
            <Text style={ls.addresseeLine}>{inquiry.contact_person}</Text>
            <Text style={ls.addresseeLine}>{inquiry.company}</Text>
          </View>

          {/* Salutation */}
          <Text style={ls.salutation}>Dear {inquiry.contact_person},</Text>

          {/* Body paragraphs */}
          <Text style={ls.paragraph}>
            Thank you for considering Eaglewatch Security Services for your security requirements. We are a licensed private security agency — PADPAO member and DOLE / PNP-SOSIA compliant — with a proven track record of protecting commercial, retail, and industrial sites across Metro Manila and nearby provinces.
          </Text>

          <Text style={ls.paragraph}>{deploymentSentence}</Text>

          {/* 5. Deployment bullets */}
          <Text style={ls.sectionHeading}>Our Deployment Includes</Text>
          <View style={ls.bulletList}>
            {DEPLOYMENT_BULLETS.map((item, i) => (
              <View key={i} style={ls.bulletRow}>
                {/* 3×3 navy square bullet marker */}
                <View style={ls.bulletMarker} />
                <Text style={ls.bulletText}>{item}</Text>
              </View>
            ))}
          </View>

          {/* 6. Pricing section */}
          {pricing == null ? (
            <Text style={ls.paragraph}>
              A detailed quotation will be provided upon completion of a site survey, which we can schedule at your convenience.
            </Text>
          ) : (
            <>
              <Text style={ls.pricingIntro}>
                Indicative pricing is summarized below; a final quotation will be confirmed upon completion of a site survey.
              </Text>

              {/* Quotation table — wrap={false} avoids awkward page breaks */}
              <View style={ls.table} wrap={false}>
                {/* Navy header row */}
                <View style={ls.tableHeaderRow}>
                  <Text style={[ls.th, ls.colDesc]}>Description</Text>
                  <Text style={[ls.th, ls.colQty]}>Qty</Text>
                  <Text style={[ls.th, ls.colRate]}>Rate (per guard / mo)</Text>
                  <Text style={[ls.th, ls.colTotal]}>Monthly Total</Text>
                </View>
                {/* Data row */}
                <View style={ls.tableDataRow}>
                  <Text style={[ls.td, ls.colDesc]}>Security Guard Services</Text>
                  <Text style={[ls.td, ls.colQty]}>{pricing.guards}</Text>
                  <Text style={[ls.td, ls.colRate]}>{formatPeso(pricing.ratePerGuard)}</Text>
                  <Text style={[ls.td, ls.colTotal]}>{formatPeso(pricing.monthlyTotal)}</Text>
                </View>
                {/* Highlighted total row */}
                <View style={ls.annualTotalRow}>
                  <Text style={ls.annualTotalLabel}>Estimated 12-month contract value:</Text>
                  <Text style={ls.annualTotalValue}>{formatPeso(pricing.annualTotal)}</Text>
                </View>
              </View>

              {/* Terms note */}
              <Text style={ls.termsNote}>
                Pricing is indicative and subject to final site survey and contract. Billing is monthly and inclusive of guard wages, statutory benefits, supervision, uniforms, and equipment.
              </Text>
            </>
          )}

          {/* 7. Closing paragraph */}
          <Text style={ls.closing}>
            We would welcome the opportunity to discuss your requirements in more detail. Please feel free to contact our Operations Manager{signatoryName !== '' ? `, ${signatoryName},` : ''} or email us at {replyTo[0]}.
          </Text>

          {/* Signature block */}
          <View style={ls.signatureBlock}>
            <Text style={ls.signatureOpening}>Respectfully yours,</Text>
            {signatoryName !== '' && <Text style={ls.signatureName}>{signatoryName}</Text>}
            <Text style={ls.signatureTitle}>{signatory.title}</Text>
            <Text style={ls.signatureAgency}>{AGENCY_NAME}</Text>
            <Text style={ls.signatureContact}>Mobile: {mobile}</Text>
          </View>

        </View>

        {/* 8. Footer — sits at page bottom via marginTop: 'auto' on .footer */}
        <View style={ls.footer}>
          <Text style={ls.footerLine}>This proposal is valid for 30 days from the date above.</Text>
          <Text style={ls.footerLine}>Eaglewatch Security Services · eaglewatch.ph</Text>
        </View>

      </Page>
    </Document>
  )
}
