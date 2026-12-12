// @react-pdf/renderer Document for a training certificate (module or curriculum).
// Ceremonial A4 landscape, double-border frame, letterhead banner, and a vector
// notary medallion that anchors the centre. Built-in Times/Helvetica (a
// certificate prints no ₱, so no Arimo registration). Keep in lock-step with
// docs/brainstorms/2026-06-23-lms-recert-certificates-mockup.html.
// SERVER-ONLY (reads public/ off disk via process.cwd()). Never import from a
// client component — reach it only through the nodejs route.
import { Document, Page, Text, View, Image, StyleSheet, Svg, Circle, Polygon } from '@react-pdf/renderer'
import path from 'path'
import { fmtCertDate } from '@/lib/training/certificate'
import type { CertificateData } from '@/types/training'

const C = {
  navy: '#0b2545', ink: '#0f172a', muted: '#475569', faint: '#64748b',
  border: '#cbd5e1', gold: '#b08400', goldSoft: '#d8b24a', cream: '#fffdf7',
  emerald: '#047857', emeraldBg: '#d1fae5',
  amber: '#b45309', amberBg: '#fef3c7',
  red: '#b91c1c', redBg: '#fee2e2',
}

const TONE: Record<CertificateData['validity']['tone'], { fg: string; bg: string }> = {
  emerald: { fg: C.emerald, bg: C.emeraldBg },
  amber:   { fg: C.amber,   bg: C.amberBg },
  red:     { fg: C.red,     bg: C.redBg },
}

/** Points string for an n-pointed star centred at (cx,cy). */
function starPoints(cx: number, cy: number, outer: number, inner: number, n = 5, rotDeg = -90): string {
  const pts: string[] = []
  for (let i = 0; i < n * 2; i++) {
    const r = i % 2 === 0 ? outer : inner
    const a = (Math.PI / n) * i + (rotDeg * Math.PI) / 180
    pts.push(`${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`)
  }
  return pts.join(' ')
}

/** Vector notary medallion: double gold ring + guilloché dot band + central star.
 *  Purely geometric (no embedded image / Svg text) so it renders identically on
 *  the Node server. Fills the certificate's centre void. */
function SealMedallion({ size = 108 }: { size?: number }) {
  const cx = 60, cy = 60
  const dots = Array.from({ length: 28 }, (_, i) => {
    const a = (Math.PI * 2 * i) / 28
    return { x: cx + 41 * Math.cos(a), y: cy + 41 * Math.sin(a) }
  })
  return (
    <Svg width={size} height={size} viewBox="0 0 120 120">
      <Circle cx={cx} cy={cy} r={46} fill={C.cream} stroke={C.gold} strokeWidth={1.5} />
      {dots.map((d, i) => (
        <Circle key={i} cx={d.x} cy={d.y} r={0.85} fill={C.gold} />
      ))}
      <Circle cx={cx} cy={cy} r={37} fill="none" stroke={C.goldSoft} strokeWidth={0.75} />
      <Polygon points={starPoints(cx, cy, 19, 8)} fill={C.gold} />
      <Polygon points={starPoints(cx, cy, 8.5, 3.6)} fill={C.cream} />
    </Svg>
  )
}

const s = StyleSheet.create({
  page: { padding: 18, fontFamily: 'Times-Roman', color: C.ink },
  frameOuter: { flex: 1, borderWidth: 2, borderColor: C.navy, position: 'relative' },
  frameInner: { flex: 1, borderWidth: 1, borderColor: C.gold, margin: 6, paddingVertical: 24, paddingHorizontal: 44, alignItems: 'center' },

  banner: { width: 520, height: 57, alignSelf: 'center' },
  contact: { fontFamily: 'Helvetica', fontSize: 7.5, color: C.muted, marginTop: 3 },
  bannerRule: { width: '100%', borderBottomWidth: 1, borderBottomColor: C.border, marginTop: 6 },

  title: { marginTop: 16, fontFamily: 'Times-Bold', fontSize: 25, letterSpacing: 2.5, color: C.navy, textTransform: 'uppercase' },
  titleRule: { width: 210, height: 2, backgroundColor: C.gold, marginTop: 6 },

  lede: { marginTop: 18, fontFamily: 'Times-Italic', fontSize: 12, color: C.muted },
  name: { marginTop: 5, fontFamily: 'Times-Bold', fontSize: 31, color: C.ink, letterSpacing: 0.3 },
  nameRule: { width: 96, height: 1.5, backgroundColor: C.goldSoft, marginTop: 7 },
  ident: { marginTop: 7, fontFamily: 'Helvetica', fontSize: 10, color: C.muted },
  forLine: { marginTop: 16, fontFamily: 'Times-Italic', fontSize: 12, color: C.muted },
  subject: { marginTop: 4, fontFamily: 'Times-Bold', fontSize: 18, color: C.navy, textAlign: 'center' },

  spacer: { flexGrow: 1 },
  sealWrap: { alignItems: 'center', justifyContent: 'center' },

  validity: { flexDirection: 'row', gap: 40, alignItems: 'flex-end', justifyContent: 'center', fontFamily: 'Helvetica', alignSelf: 'center' },
  vcol: { alignItems: 'center' },
  vlabel: { fontSize: 7.5, textTransform: 'uppercase', letterSpacing: 0.8, color: C.faint, fontFamily: 'Helvetica-Bold' },
  vval: { fontSize: 11, color: C.ink, marginTop: 3 },
  pill: { fontSize: 10, fontFamily: 'Helvetica-Bold', paddingVertical: 2, paddingHorizontal: 11, borderRadius: 8, marginTop: 3 },

  footer: { marginTop: 16, width: '100%', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', borderTopWidth: 1, borderTopColor: C.border, paddingTop: 8 },
  sig: { alignItems: 'center', width: 200 },
  sigLine: { width: 180, borderBottomWidth: 1, borderBottomColor: C.ink, height: 28 },
  sigRole: { fontFamily: 'Helvetica', fontSize: 8.5, color: C.muted, textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 3 },
  meta: { fontFamily: 'Helvetica', fontSize: 7.5, color: C.faint, textAlign: 'right', maxWidth: 320, lineHeight: 1.5 },
  serial: { fontFamily: 'Courier', fontSize: 8.5, color: C.muted },

  watermark: { position: 'absolute', top: '42%', left: 0, right: 0, textAlign: 'center', fontFamily: 'Helvetica-Bold', fontSize: 110, color: 'rgba(185,28,28,0.10)', transform: 'rotate(-22deg)' },
})

export default function TrainingCertificatePdf({ data }: { data: CertificateData }) {
  const bannerPath = path.join(process.cwd(), 'public', 'letterhead-banner.png')
  const tone = TONE[data.validity.tone]
  const expired = data.validity.state === 'overdue'
  const titleText = data.kind === 'module' ? 'Certificate of Training Completion' : 'Certificate of Completion'
  const subject = data.kind === 'module'
    ? `${data.subjectTitle}${data.subjectVersion != null ? ` (v${data.subjectVersion})` : ''}`
    : `the “${data.subjectTitle}” training curriculum`
  const identParts = [data.recipient.guardCode, data.recipient.position, data.recipient.detachmentName].filter(Boolean)

  return (
    <Document>
      <Page size="A4" orientation="landscape" style={s.page}>
        <View style={s.frameOuter}>
          {expired && <Text style={s.watermark} fixed>EXPIRED</Text>}
          <View style={s.frameInner}>
            <Image src={bannerPath} style={s.banner} />
            <Text style={s.contact}>Email: eaglewatch9002@eaglewatch.ph</Text>
            <View style={s.bannerRule} />

            <Text style={s.title}>{titleText}</Text>
            <View style={s.titleRule} />

            <Text style={s.lede}>This certifies that</Text>
            <Text style={s.name}>{data.recipient.fullName}</Text>
            <View style={s.nameRule} />
            {identParts.length > 0 && <Text style={s.ident}>{identParts.join('  ·  ')}</Text>}

            <Text style={s.forLine}>has successfully completed</Text>
            <Text style={s.subject}>{subject}</Text>

            <View style={s.spacer} />
            <View style={s.sealWrap}><SealMedallion /></View>
            <View style={s.spacer} />

            <View style={s.validity}>
              <View style={s.vcol}>
                <Text style={s.vlabel}>Completed</Text>
                <Text style={s.vval}>{fmtCertDate(data.validFrom)}</Text>
              </View>
              <View style={s.vcol}>
                <Text style={s.vlabel}>Valid until</Text>
                <Text style={s.vval}>{data.validUntil ? fmtCertDate(data.validUntil) : 'No scheduled re-certification'}</Text>
              </View>
              <View style={s.vcol}>
                <Text style={s.vlabel}>Status</Text>
                <Text style={[s.pill, { color: tone.fg, backgroundColor: tone.bg }]}>{data.validity.label}</Text>
              </View>
            </View>

            <View style={s.footer}>
              <View style={s.sig}>
                <View style={s.sigLine} />
                <Text style={s.sigRole}>Training Officer</Text>
              </View>
              <View style={s.meta}>
                <Text style={s.serial}>{data.serial}</Text>
                <Text>Generated {fmtCertDate(data.generatedAt)}</Text>
                <Text>System-generated from official Eaglewatch training records · valid without a signature.</Text>
              </View>
            </View>
          </View>
        </View>
      </Page>
    </Document>
  )
}
