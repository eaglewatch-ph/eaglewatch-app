'use client'

import Image from 'next/image'
import PhotoLightbox from '@/components/PhotoLightbox'
import ClientLogo from '@/components/clients/ClientLogo'
import type { PublicCi } from '@/lib/critical-incidents/public-share'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

function Field({ label, value }: { label: string; value: string | null }) {
  if (!value) return null
  return (
    <div className="py-1.5">
      <dt className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{label}</dt>
      <dd className="mt-0.5 whitespace-pre-wrap text-sm text-zinc-800">{value}</dd>
    </div>
  )
}

function fmt(ts: string | null): string | null {
  if (!ts) return null
  return formatPhtDateTime(new Date(ts), 'medium')
}

function BoolField({ label, value }: { label: string; value: boolean | null }) {
  if (value == null) return null
  return (
    <div className="py-1.5">
      <dt className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{label}</dt>
      <dd className="mt-0.5 text-sm text-zinc-800">{value ? 'Yes' : 'No'}</dd>
    </div>
  )
}

type Props = {
  ci: PublicCi
  photoUrls: string[]
  videoUrls: string[]
}

export function SharedCiView({ ci, photoUrls, videoUrls }: Props) {
  const mapHref =
    ci.latitude != null && ci.longitude != null
      ? `https://www.google.com/maps?q=${ci.latitude},${ci.longitude}`
      : null

  return (
    <main className="mx-auto max-w-2xl p-5 sm:p-8">
      {/* Header */}
      <header className="flex items-center gap-3 border-b border-zinc-200 pb-4">
        <Image src="/logo.png" alt="Eagle Watch" width={44} height={44} />
        <div>
          <p className="text-sm font-bold text-zinc-900">Eagle Watch Security Services</p>
          <p className="text-xs text-zinc-500">
            Critical Incident Report{ci.incident_ref ? ` · ${ci.incident_ref}` : ''}
          </p>
        </div>
        {ci.client_logo_url && (
          <>
            <span className="select-none text-xs text-zinc-300">·</span>
            <div className="flex flex-col items-center gap-0.5">
              <ClientLogo
                name={ci.client_name ?? ''}
                logoUrl={ci.client_logo_url}
                size={44}
              />
              {ci.client_name && (
                <p className="text-center text-[10px] leading-tight text-zinc-400">
                  Prepared for {ci.client_name}
                </p>
              )}
            </div>
          </>
        )}
      </header>

      {/* Incident summary */}
      <section className="mt-4">
        <h2 className="text-sm font-bold text-zinc-900">Incident summary</h2>
        <dl className="mt-1 divide-y divide-zinc-100">
          <Field label="Reference" value={ci.incident_ref} />
          <Field label="Type" value={ci.incident_type} />
          <Field
            label="Risk"
            value={
              ci.risk_category
                ? ci.risk_category[0].toUpperCase() + ci.risk_category.slice(1)
                : null
            }
          />
          <Field label="Incident date" value={fmt(ci.incident_date)} />
          <Field label="Report filed" value={fmt(ci.created_at)} />
          <Field label="Location" value={ci.location_name} />
          <Field label="Security Assistant" value={ci.sa_name} />
        </dl>
      </section>

      {/* 5W+H */}
      <section className="mt-4">
        <h2 className="text-sm font-bold text-zinc-900">What happened (5W + H)</h2>
        <dl className="mt-1 divide-y divide-zinc-100">
          <Field label="Who" value={ci.who_text} />
          <Field label="What" value={ci.what_text} />
          <Field label="When" value={ci.when_text} />
          <Field label="Where" value={ci.where_text} />
          <Field label="Why" value={ci.why_text} />
          <Field label="How" value={ci.how_text} />
        </dl>
      </section>

      {/* Response */}
      <section className="mt-4">
        <h2 className="text-sm font-bold text-zinc-900">Response</h2>
        <dl className="mt-1 divide-y divide-zinc-100">
          <Field label="Actions taken" value={ci.actions_taken} />
          <Field label="Recommendation" value={ci.recommendation} />
          <Field label="Investigation result" value={ci.investigation_result} />
          <BoolField label="Authorities notified" value={ci.agency_notified} />
          <BoolField label="CCTV requested" value={ci.cctv_requested} />
          <BoolField label="Footage provided to police" value={ci.cctv_given_to_police} />
        </dl>
      </section>

      {/* Resolution */}
      <section className="mt-4">
        <h2 className="text-sm font-bold text-zinc-900">Resolution</h2>
        <dl className="mt-1 divide-y divide-zinc-100">
          <BoolField label="Resolved" value={ci.is_resolved} />
          {ci.is_resolved && (
            <>
              <Field label="Resolved on" value={fmt(ci.resolved_at)} />
              <Field label="Resolution notes" value={ci.resolution_notes} />
            </>
          )}
        </dl>
      </section>

      {/* Location (GPS) */}
      {mapHref && (
        <section className="mt-4">
          <h2 className="text-sm font-bold text-zinc-900">Location</h2>
          <div className="mt-1 py-1.5">
            <a
              className="text-sm text-blue-600 underline"
              href={mapHref}
              target="_blank"
              rel="noopener noreferrer"
            >
              View on map ({ci.latitude}, {ci.longitude})
            </a>
          </div>
        </section>
      )}

      {/* Evidence — Photos */}
      {photoUrls.length > 0 && (
        <section className="mt-4">
          <h2 className="text-sm font-bold text-zinc-900">Evidence photos</h2>
          <div className="mt-2 flex flex-wrap gap-2">
            {photoUrls.map((url, i) => (
              <PhotoLightbox key={i} src={url} alt={`Photo ${i + 1}`} className="w-22">
                <Image
                  src={url}
                  alt={`Photo ${i + 1}`}
                  width={88}
                  height={88}
                  unoptimized
                  className="rounded object-cover"
                />
              </PhotoLightbox>
            ))}
          </div>
        </section>
      )}

      {/* Evidence — Videos (CI-specific) */}
      {videoUrls.length > 0 && (
        <section className="mt-4">
          <h2 className="text-sm font-bold text-zinc-900">Evidence videos</h2>
          <div className="mt-2 flex flex-col gap-3">
            {videoUrls.map((url, i) => (
              // eslint-disable-next-line jsx-a11y/media-has-caption
              <video
                key={i}
                src={url}
                controls
                className="w-full max-w-lg rounded"
                style={{ maxHeight: '360px' }}
              />
            ))}
          </div>
        </section>
      )}

      <footer className="mt-8 border-t border-zinc-200 pt-4 text-center text-xs text-zinc-400">
        Shared securely by Eagle Watch Security Services. This is a read-only summary.
      </footer>
    </main>
  )
}
